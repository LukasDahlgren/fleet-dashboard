// Downloads an official Node.js 20+ LTS build into a Fleet-owned directory.
// URLs are built here; nothing from the index is treated as a download address.
// The archive must match SHA-256 from nodejs.org before it is unpacked.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const runFile = promisify(execFile);
const DIST = 'https://nodejs.org/dist';
const INDEX_URL = `${DIST}/index.json`;
const ALLOWED_HOSTS = new Set(['nodejs.org']);
const MIN_MAJOR = 20;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_SUMS_BYTES = 64 * 1024;
const MAX_ARCHIVE_BYTES = 120 * 1024 * 1024;
const USER_AGENT = 'Fleet-Dashboard';
const VERSION_RE = /^v\d+\.\d+\.\d+$/;

export function defaultNodeDir({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (env.FLEET_NODE_DIR) return env.FLEET_NODE_DIR;
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    return path.join(local, 'fleet', 'node');
  }
  return path.join(homedir, '.local', 'share', 'fleet', 'node');
}

export function bundledNodePath(dest, platform = process.platform) {
  return platform === 'win32' ? path.join(dest, 'node.exe') : path.join(dest, 'bin', 'node');
}

export function nodeMajor(version) {
  const match = String(version || '').trim().replace(/^v/i, '').match(/^(\d+)/);
  return match ? Number.parseInt(match[1], 10) : 0;
}

export function isSuitableNodeVersion(version, minMajor = MIN_MAJOR) {
  return nodeMajor(version) >= minMajor;
}

export function nodeFileKey(platform, arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'osx-arm64-tar';
  if (platform === 'darwin' && arch === 'x64') return 'osx-x64-tar';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'win32' && arch === 'arm64') return 'win-arm64-zip';
  if (platform === 'win32' && arch === 'x64') return 'win-x64-zip';
  throw new Error(`No official Node.js build for ${platform} ${arch}.`);
}

export function nodeArchiveName(version, platform, arch) {
  const tag = String(version || '').startsWith('v') ? String(version) : `v${version}`;
  if (!VERSION_RE.test(tag)) throw new Error('Node.js version is wrong.');
  nodeFileKey(platform, arch);
  if (platform === 'win32') return `node-${tag}-win-${arch}.zip`;
  if (platform === 'darwin') return `node-${tag}-darwin-${arch}.tar.gz`;
  return `node-${tag}-linux-${arch}.tar.gz`;
}

export function nodeDistUrl(version, fileName) {
  const tag = String(version || '').startsWith('v') ? String(version) : `v${version}`;
  if (!VERSION_RE.test(tag)) throw new Error('Node.js version is wrong.');
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new Error('Node.js file name is wrong.');
  }
  return `${DIST}/${tag}/${fileName}`;
}

export function parseSha256Sums(text) {
  const hashes = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) hashes[match[2].trim()] = match[1].toLowerCase();
  }
  return hashes;
}

export function expectedHash(name, sumsText) {
  const hash = parseSha256Sums(sumsText)[name];
  if (!hash) throw new Error(`No SHA-256 for ${name}.`);
  return hash;
}

export function pickNodeRelease(index, { platform = process.platform, arch = process.arch, minMajor = MIN_MAJOR } = {}) {
  const key = nodeFileKey(platform, arch);
  if (!Array.isArray(index)) throw new Error('Node.js release index is wrong.');
  for (const rel of index) {
    if (!rel || !rel.lts) continue;
    const version = String(rel.version || '');
    if (!VERSION_RE.test(version)) continue;
    if (nodeMajor(version) < minMajor) continue;
    const files = Array.isArray(rel.files) ? rel.files : [];
    if (!files.includes(key)) continue;
    return { version, archive: nodeArchiveName(version, platform, arch), fileKey: key };
  }
  throw new Error(`No official Node.js ${minMajor}+ LTS build for ${platform} ${arch}.`);
}

function allowedUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Node.js download address is wrong.'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Node.js downloads must use https.');
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname)) throw new Error('Node.js download left nodejs.org.');
  if (!parsed.pathname.startsWith('/dist/')) throw new Error('Node.js download left the official dist path.');
  return parsed;
}

async function fetchAllowed(url, { fetchImpl = fetch, hops = 0 } = {}) {
  if (hops > 5) throw new Error('Node.js download redirected too many times.');
  allowedUrl(url);
  const res = await fetchImpl(url, {
    redirect: 'manual',
    headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
  });
  if (res.status >= 300 && res.status < 400) {
    const next = res.headers.get('location');
    if (!next) throw new Error('Node.js download redirected without a next address.');
    return fetchAllowed(new URL(next, url).href, { fetchImpl, hops: hops + 1 });
  }
  if (!res.ok) throw new Error(`Node.js download failed (${res.status}).`);
  return res;
}

async function readBody(res, limit) {
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > limit) throw new Error('Node.js download is too large.');
  return buf;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function defaultExtract(archive, dest, platform) {
  fs.mkdirSync(dest, { recursive: true });
  if (platform === 'win32') {
    await runFile('powershell.exe', [
      '-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`,
    ], { timeout: 120_000 });
    return;
  }
  await runFile('tar', ['-xzf', archive, '-C', dest], { timeout: 120_000 });
}

function extractedRoot(unpackDir, archiveName) {
  const folder = archiveName.replace(/\.(tar\.gz|zip)$/i, '');
  const nested = path.join(unpackDir, folder);
  if (fs.existsSync(nested)) return nested;
  const entries = fs.readdirSync(unpackDir);
  if (entries.length === 1) {
    const only = path.join(unpackDir, entries[0]);
    if (fs.statSync(only).isDirectory()) return only;
  }
  throw new Error('The Node.js archive did not contain the expected folder.');
}

export async function downloadVerifiedArchive(url, dest, expected, { fetchImpl = fetch } = {}) {
  const res = await fetchAllowed(url, { fetchImpl });
  const buf = await readBody(res, MAX_ARCHIVE_BYTES);
  fs.writeFileSync(dest, buf);
  const got = sha256File(dest);
  if (got !== expected) {
    fs.rmSync(dest, { force: true });
    throw new Error('SHA-256 did not match for the Node.js download.');
  }
  return got;
}

export async function installBundledNode({
  fetchImpl = fetch,
  extractImpl = defaultExtract,
  dest = defaultNodeDir(),
  platform = process.platform,
  arch = process.arch,
  force = false,
} = {}) {
  const nodePath = bundledNodePath(dest, platform);
  if (!force && fs.existsSync(nodePath)) {
    return { ok: true, updated: false, dest, nodePath, version: readInstalledVersion(dest) };
  }

  const indexRes = await fetchAllowed(INDEX_URL, { fetchImpl });
  const index = JSON.parse((await readBody(indexRes, MAX_INDEX_BYTES)).toString('utf8'));
  const release = pickNodeRelease(index, { platform, arch });
  const sumsUrl = nodeDistUrl(release.version, 'SHASUMS256.txt');
  const archiveUrl = nodeDistUrl(release.version, release.archive);
  const sumsText = (await readBody(await fetchAllowed(sumsUrl, { fetchImpl }), MAX_SUMS_BYTES)).toString('utf8');
  const hash = expectedHash(release.archive, sumsText);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-node-'));
  try {
    const archive = path.join(tmp, release.archive);
    await downloadVerifiedArchive(archiveUrl, archive, hash, { fetchImpl });
    const unpack = path.join(tmp, 'unpack');
    await extractImpl(archive, unpack, platform);
    const root = extractedRoot(unpack, release.archive);
    const staged = `${dest}.installing`;
    fs.rmSync(staged, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(root, staged, { recursive: true });
    fs.writeFileSync(path.join(staged, 'VERSION'), `${release.version}\n`);
    const stagedNode = bundledNodePath(staged, platform);
    if (!fs.existsSync(stagedNode)) throw new Error('The Node.js archive has no node binary.');
    if (platform !== 'win32') fs.chmodSync(stagedNode, 0o755);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staged, dest);
    return { ok: true, updated: true, dest, nodePath: bundledNodePath(dest, platform), version: release.version };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function readInstalledVersion(dest) {
  try { return fs.readFileSync(path.join(dest, 'VERSION'), 'utf8').trim(); } catch { return ''; }
}

function parseArgs(argv) {
  const out = { dest: '', force: false, printPath: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') out.force = true;
    else if (arg === '--print-path') out.printPath = true;
    else if (arg === '--dest') {
      out.dest = argv[i + 1] || '';
      i += 1;
    } else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/bundle-node.mjs [--dest DIR] [--force] [--print-path]');
    return;
  }
  const dest = args.dest || defaultNodeDir();
  if (args.printPath) {
    const nodePath = bundledNodePath(dest);
    if (!fs.existsSync(nodePath)) {
      console.error(`No bundled Node at ${nodePath}`);
      process.exit(1);
    }
    console.log(nodePath);
    return;
  }
  const result = await installBundledNode({ dest, force: args.force });
  console.log(result.updated
    ? `Installed Node.js ${result.version} at ${result.nodePath}`
    : `Node.js is already bundled at ${result.nodePath}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
