'use strict';

// Installs or updates the official TailRemote Windows host. The agent downloads the unmodified
// release, checks SHA-256 and Authenticode, then runs the signed installer.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const RELEASE_API = 'https://api.github.com/repos/LewisOrton/tailremote/releases/latest';
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const USER_AGENT = 'Fleet-Dashboard';

function parseSha256Sums(text) {
  const hashes = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) hashes[match[2].trim()] = match[1].toLowerCase();
  }
  return hashes;
}

function expectedHash(name, { sumsText = '', sidecarText = '', digest = '' } = {}) {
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

function versionFromTag(tag) {
  return String(tag || '').trim().replace(/^v/i, '');
}

function compareVersions(a, b) {
  const left = String(a || '0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const right = String(b || '0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const d = (left[i] || 0) - (right[i] || 0);
    if (d) return d;
  }
  return 0;
}

function pickAsset(assets, names) {
  const list = Array.isArray(assets) ? assets : [];
  for (const name of names) {
    const found = list.find((asset) => asset?.name === name);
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

async function fetchLatestRelease({ fetchImpl = fetch } = {}) {
  const res = await fetchAllowed(RELEASE_API, { fetchImpl, headers: { Accept: 'application/vnd.github+json' } });
  const release = JSON.parse((await readBody(res, 2 * 1024 * 1024)).toString('utf8'));
  if (!release || release.draft || release.prerelease || !Array.isArray(release.assets)) {
    throw new Error('TailRemote has no official release to install.');
  }
  return release;
}

function run(cmd, args, timeout = 30_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

function candidateExes() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  return [
    path.join(pf, 'TailRemote', 'TailRemote.exe'),
    path.join(local, 'Programs', 'TailRemote', 'TailRemote.exe'),
    path.join(local, 'TailRemote', 'TailRemote.exe'),
  ];
}

function findInstalledExe() {
  return candidateExes().find((file) => fs.existsSync(file)) || '';
}

function startHost(exe) {
  if (!exe) return;
  spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

async function installedVersion(exe, runCmd) {
  if (!exe) return '';
  const script = `(Get-Item -LiteralPath $env:FLEET_TR_EXE).VersionInfo.ProductVersion`;
  const res = await runCmd('powershell.exe', ['-NoProfile', '-Command', script], 8000, { FLEET_TR_EXE: exe });
  return res.ok ? res.stdout.trim() : '';
}

async function sidecarText(asset, assets, fetchImpl) {
  const side = pickAsset(assets, [`${asset.name}.sha256`]);
  if (!side?.browser_download_url) return '';
  const res = await fetchAllowed(side.browser_download_url, { fetchImpl });
  return (await readBody(res, 4096)).toString('utf8');
}

async function sumsText(release, fetchImpl) {
  const sums = pickAsset(release.assets, ['SHA256SUMS.txt']);
  if (!sums?.browser_download_url) return '';
  const res = await fetchAllowed(sums.browser_download_url, { fetchImpl });
  return (await readBody(res, 64 * 1024)).toString('utf8');
}

async function installOrUpdateWindows({
  fetchImpl = fetch,
  runCmd = (cmd, args, timeout, env) => new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  }),
  platform = process.platform,
  findExe = findInstalledExe,
} = {}) {
  if (platform !== 'win32') throw new Error('TailRemote for the PC can only be installed on Windows.');
  const exe = findExe();
  const current = await installedVersion(exe, runCmd);
  let release;
  try {
    release = await fetchLatestRelease({ fetchImpl });
  } catch (err) {
    if (current || exe) return { ok: true, updated: false, version: current, message: 'TailRemote is already installed.' };
    throw err;
  }
  const latest = versionFromTag(release.tag_name);
  if ((current || exe) && latest && current && compareVersions(current, latest) >= 0) {
    startHost(exe);
    return { ok: true, updated: false, version: current, message: 'TailRemote is already up to date.' };
  }

  const asset = pickAsset(release.assets, ['TailRemote-windows-x64-setup.exe']);
  if (!asset?.browser_download_url) throw new Error('The TailRemote release has no Windows installer.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-tailremote-'));
  const setup = path.join(dir, 'TailRemote-windows-x64-setup.exe');
  try {
    const sums = await sumsText(release, fetchImpl);
    const sidecar = sums && parseSha256Sums(sums)[asset.name] ? '' : await sidecarText(asset, release.assets, fetchImpl);
    const hash = expectedHash(asset.name, { sumsText: sums, sidecarText: sidecar, digest: asset.digest });
    const downloaded = await fetchAllowed(asset.browser_download_url, { fetchImpl });
    const buf = await readBody(downloaded);
    fs.writeFileSync(setup, buf);
    const got = crypto.createHash('sha256').update(buf).digest('hex');
    if (got !== hash) throw new Error('SHA-256 did not match for the TailRemote installer.');
    const signed = await runCmd('powershell.exe', [
      '-NoProfile', '-Command',
      "$s = Get-AuthenticodeSignature -LiteralPath $env:FLEET_TR_SETUP; if ($s.Status -ne 'Valid') { exit 1 }; $s.Status",
    ], 20_000, { FLEET_TR_SETUP: setup });
    if (!signed.ok) throw new Error('TailRemote failed the Windows signature check.');
    const installed = await runCmd(setup, ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES'], 120_000);
    if (!installed.ok) throw new Error(installed.stderr.trim() || 'The TailRemote installer failed.');
    const next = findExe();
    if (!next) throw new Error('TailRemote installed, but TailRemote.exe was not found.');
    startHost(next);
    return {
      ok: true,
      updated: Boolean(exe),
      version: latest,
      message: exe ? 'TailRemote updated.' : 'TailRemote installed.',
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = {
  parseSha256Sums,
  expectedHash,
  compareVersions,
  pickAsset,
  installOrUpdateWindows,
  findInstalledExe,
};
