// Installs or updates the official TailRemote host. Fleet does not ship TailRemote's code:
// the Hub downloads the unmodified release, checks its hash and signature, then installs it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const RELEASE_API = 'https://api.github.com/repos/LewisOrton/tailremote/releases/latest';
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const USER_AGENT = 'Fleet-Dashboard';

export function parseSha256Sums(text) {
  const hashes = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) hashes[match[2].trim()] = match[1].toLowerCase();
  }
  return hashes;
}

export function expectedHash(name, { sumsText = '', sidecarText = '', digest = '' } = {}) {
  const fromSums = parseSha256Sums(sumsText)[name];
  const sidecar = String(sidecarText || '').trim().split(/\s+/)[0];
  const fromSidecar = /^[a-fA-F0-9]{64}$/.test(sidecar) ? sidecar.toLowerCase() : '';
  const fromDigest = String(digest || '').startsWith('sha256:') ? digest.slice(7).toLowerCase() : '';
  const hash = fromSums || fromSidecar || fromDigest;
  if (!hash) throw new Error(`No SHA-256 for ${name}.`);
  if (fromSums && fromSidecar && fromSums !== fromSidecar) throw new Error(`SHA-256 files disagree for ${name}.`);
  if (fromSums && fromDigest && fromSums !== fromDigest) throw new Error(`GitHub digest disagrees for ${name}.`);
  return hash;
}

export function versionFromTag(tag) {
  return String(tag || '').trim().replace(/^v/i, '');
}

export function compareVersions(a, b) {
  const left = String(a || '0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const right = String(b || '0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const d = (left[i] || 0) - (right[i] || 0);
    if (d) return d;
  }
  return 0;
}

export function pickAsset(assets, names) {
  const list = Array.isArray(assets) ? assets : [];
  for (const name of names) {
    const found = list.find((asset) => asset?.name === name);
    if (found) return found;
  }
  for (const name of names) {
    const found = list.find((asset) => String(asset?.name || '').endsWith(name));
    if (found) return found;
  }
  return null;
}

function allowedUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('TailRemote download address is wrong.'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('TailRemote downloads must use https.');
  if (!ALLOWED_HOSTS.has(parsed.hostname)) throw new Error('TailRemote download left GitHub.');
  return parsed;
}

async function fetchAllowed(url, { fetchImpl = fetch, headers = {}, hops = 0 } = {}) {
  if (hops > 5) throw new Error('TailRemote download redirected too many times.');
  allowedUrl(url);
  const res = await fetchImpl(url, {
    redirect: 'manual',
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/octet-stream', ...headers },
  });
  if (res.status >= 300 && res.status < 400) {
    const next = res.headers.get('location');
    if (!next) throw new Error('TailRemote download redirected without a next address.');
    return fetchAllowed(new URL(next, url).href, { fetchImpl, headers, hops: hops + 1 });
  }
  if (!res.ok) throw new Error(`TailRemote download failed (${res.status}).`);
  return res;
}

async function readBody(res, limit = MAX_DOWNLOAD_BYTES) {
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > limit) throw new Error('TailRemote download is too large.');
  return buf;
}

export async function fetchLatestRelease({ fetchImpl = fetch } = {}) {
  const res = await fetchAllowed(RELEASE_API, { fetchImpl, headers: { Accept: 'application/vnd.github+json' } });
  const release = JSON.parse((await readBody(res, 2 * 1024 * 1024)).toString('utf8'));
  if (!release || release.draft || release.prerelease || !Array.isArray(release.assets)) {
    throw new Error('TailRemote has no official release to install.');
  }
  return release;
}

async function downloadToFile(url, dest, { fetchImpl = fetch } = {}) {
  const res = await fetchAllowed(url, { fetchImpl });
  const buf = await readBody(res);
  fs.writeFileSync(dest, buf);
  return buf;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function sidecarText(asset, assets, fetchImpl) {
  const side = pickAsset(assets, [`${asset.name}.sha256`]);
  if (!side?.browser_download_url) return '';
  const res = await fetchAllowed(side.browser_download_url, { fetchImpl });
  return (await readBody(res, 4096)).toString('utf8');
}

export async function downloadVerifiedAsset(asset, assets, dest, { fetchImpl = fetch, sumsText = '' } = {}) {
  if (!asset?.browser_download_url || !asset.name) throw new Error('TailRemote release is missing that file.');
  const sidecar = sumsText && parseSha256Sums(sumsText)[asset.name] ? '' : await sidecarText(asset, assets, fetchImpl);
  const hash = expectedHash(asset.name, { sumsText, sidecarText: sidecar, digest: asset.digest });
  await downloadToFile(asset.browser_download_url, dest, { fetchImpl });
  if (sha256File(dest) !== hash) throw new Error(`SHA-256 did not match for ${asset.name}.`);
  return hash;
}

async function defaultRun(cmd, args, timeout = 30_000) {
  try {
    const { stdout, stderr } = await runFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 });
    return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    return { ok: false, stdout: String(err.stdout || ''), stderr: String(err.stderr || err.message || ''), err };
  }
}

export async function installedMacVersion(appPath, { run = defaultRun } = {}) {
  const plist = path.join(appPath, 'Contents/Info.plist');
  if (!fs.existsSync(plist)) return '';
  const res = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], 5000);
  return res.ok ? res.stdout.trim() : '';
}

async function macSums(release, fetchImpl) {
  const sums = pickAsset(release.assets, ['SHA256SUMS.txt']);
  if (!sums?.browser_download_url) return '';
  const res = await fetchAllowed(sums.browser_download_url, { fetchImpl });
  return (await readBody(res, 64 * 1024)).toString('utf8');
}

/**
 * Installs or updates TailRemote.app in /Applications from the official GitHub release.
 * Leaves an existing install alone when GitHub cannot be reached.
 */
export async function installOrUpdateMac({
  fetchImpl = fetch,
  run = defaultRun,
  platform = process.platform,
  arch = process.arch,
  applicationsDir = '/Applications',
  tmpRoot = os.tmpdir(),
} = {}) {
  if (platform !== 'darwin') throw new Error('TailRemote for the Hub Mac can only be installed on macOS.');
  if (arch !== 'arm64') throw new Error('TailRemote currently ships a Mac host for Apple Silicon.');

  const appPath = path.join(applicationsDir, 'TailRemote.app');
  const current = await installedMacVersion(appPath, { run });
  let release;
  try {
    release = await fetchLatestRelease({ fetchImpl });
  } catch (err) {
    if (current) return { ok: true, updated: false, version: current, message: 'TailRemote is already installed.' };
    throw err;
  }
  const latest = versionFromTag(release.tag_name);
  if (current && latest && compareVersions(current, latest) >= 0) {
    await run('/usr/bin/open', ['-a', appPath], 10_000);
    return { ok: true, updated: false, version: current, message: 'TailRemote is already up to date.' };
  }

  const asset = pickAsset(release.assets, ['TailRemote-arm64.zip', `TailRemote-${latest}-arm64.zip`]);
  if (!asset) throw new Error('The TailRemote release has no Mac zip.');
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'fleet-tailremote-'));
  try {
    const zip = path.join(dir, asset.name);
    const sumsText = await macSums(release, fetchImpl);
    await downloadVerifiedAsset(asset, release.assets, zip, { fetchImpl, sumsText });
    const extract = path.join(dir, 'extract');
    fs.mkdirSync(extract);
    const unpacked = await run('/usr/bin/ditto', ['-x', '-k', zip, extract], 30_000);
    if (!unpacked.ok) throw new Error('Could not unpack TailRemote.');
    const extractedApp = fs.existsSync(path.join(extract, 'TailRemote.app'))
      ? path.join(extract, 'TailRemote.app')
      : fs.readdirSync(extract).map((name) => path.join(extract, name, 'TailRemote.app')).find((p) => fs.existsSync(p));
    if (!extractedApp) throw new Error('The TailRemote zip has no TailRemote.app.');
    const signed = await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', extractedApp], 20_000);
    if (!signed.ok) throw new Error('TailRemote failed the macOS signature check.');
    if (fs.existsSync(appPath)) {
      await run('/usr/bin/osascript', ['-e', 'quit app "TailRemote"'], 8000);
      fs.rmSync(appPath, { recursive: true, force: true });
    }
    fs.mkdirSync(applicationsDir, { recursive: true });
    const copied = await run('/usr/bin/ditto', [extractedApp, appPath], 30_000);
    if (!copied.ok) throw new Error('Could not install TailRemote in Applications.');
    const installedSign = await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], 20_000);
    if (!installedSign.ok) throw new Error('The installed TailRemote failed the macOS signature check.');
    await run('/usr/bin/open', ['-a', appPath], 10_000);
    return {
      ok: true,
      updated: Boolean(current),
      version: latest || await installedMacVersion(appPath, { run }),
      message: current ? 'TailRemote updated.' : 'TailRemote installed. Allow Screen Recording and Accessibility if macOS asks.',
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
