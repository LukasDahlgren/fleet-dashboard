'use strict';

// Files on this machine: lists, reads and adds files inside a few folders and nowhere else.
//
// The Hub uses the same code for the Mac's own files (hub/files.mjs), so there is one place that decides what is
// inside a folder and which names are off limits. This file must keep working when copied to the PC on its own.
//
// The agent has no login, so all of it answers only this PC and the addresses in files.json, next to this file:
//   { "devices": ["<the Hub's Tailscale address>"] }
// Without that file every other device is refused.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const MAX_TEXT_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const STAT_BATCH = 64;
const WINDOWS_FOLDERS = ['Desktop', 'Downloads', 'Documents', 'code'];
const TEMP_PREFIX = '.fleet-upload-';
const ROOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

/* ---------- Names ---------- */

// Matched in lower case against every part of a path.
const SECRET_NAMES = [
  /^\.(?:ssh|gnupg|aws|kube|netrc|npmrc|git-credentials)$/,
  /^\.env(?:\..*)?$/,
  /\.(?:pem|key|p12|pfx)$/,
  /^id_(?:rsa|ed25519|ecdsa)/,
  /^keychains$/,
  /^credentials/,
];
const CLUTTER = new Set(['.ds_store', '.localized', 'desktop.ini', 'thumbs.db']);
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const SECRET_MESSAGE = 'Fleet keeps files that can hold keys or passwords closed.';

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

/** True for names that usually hold keys or passwords. Folds case and look-alike letters the way macOS does. */
function isSecretName(name) {
  const clean = String(name).normalize('NFKC').toLowerCase().replace(/[. ]+$/, '');
  return SECRET_NAMES.some((re) => re.test(clean));
}

/** Throws unless `name` is one plain file or folder name that may be used. */
function checkName(name, windows = process.platform === 'win32') {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\x00-\x1f\x7f/\\]/.test(name) || Buffer.byteLength(name) > 255) {
    fail(400, 'That name is not allowed.');
  }
  // A colon opens a hidden stream of another file, and Windows drops dots and spaces at the end.
  if (windows && (/[<>:"|?*]|[. ]$/.test(name) || WINDOWS_DEVICE_RE.test(name))) fail(400, "Windows doesn't allow that name.");
  if (isSecretName(name) || name.startsWith(TEMP_PREFIX)) fail(403, SECRET_MESSAGE);
}

/** "a/b/c" as checked names. Absolute paths, backslashes, "." and ".." are refused, never cleaned up. */
function splitPath(rel) {
  const text = String(rel ?? '');
  if (!text) return [];
  if (text.startsWith('/')) fail(400, 'That path is not allowed.');
  const parts = text.replace(/\/$/, '').split('/');
  for (const part of parts) checkName(part);
  return parts;
}

function isListed(name) {
  if (CLUTTER.has(name.toLowerCase())) return false;
  try {
    checkName(name);
    return true;
  } catch {
    return false;
  }
}

/* ---------- Types ---------- */

const IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  heic: 'image/heic', // only Safari shows these two
  heif: 'image/heif',
};
// Played while they load, so any size is fine.
const VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
const AUDIO_TYPES = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
};
const TYPES = { ...IMAGE_TYPES, ...VIDEO_TYPES, ...AUDIO_TYPES, pdf: 'application/pdf' };
// Always sent as plain text, so HTML and SVG are shown as source and never run.
const TEXT_EXTS = new Set(`txt md markdown log csv tsv json jsonc json5 jsonl ndjson yaml yml toml ini cfg conf properties xml svg html htm
  css scss sass less js mjs cjs jsx ts mts cts tsx vue svelte astro py rb php pl lua r jl go rs java kt kts scala groovy gradle swift m mm c h cc cpp
  cxx hpp cs fs vb dart ex exs erl hs clj sh bash zsh fish ps1 psm1 psd1 bat cmd vbs sql graphql gql proto diff patch tex bib srt vtt plist lock tf hcl
  cmake mk nix service desktop webmanifest`.split(/\s+/));
const TEXT_NAMES = new Set(`dockerfile makefile license licence readme changelog notice authors gemfile rakefile procfile brewfile caddyfile justfile
  codeowners .gitignore .gitattributes .gitmodules .gitconfig .dockerignore .editorconfig .nvmrc .prettierrc .prettierignore .eslintrc .eslintignore
  .zshrc .zprofile .zshenv .bashrc .bash_profile .profile .vimrc`.split(/\s+/));

const extOf = (name) => path.extname(name).slice(1).toLowerCase();

/**
 * 'text', 'image', 'video', 'audio' or 'pdf', or null when the file can only be downloaded.
 * 'text-part' is text too long to show whole: the browser asks for the start or the end of it.
 */
function previewKind(name, size) {
  const ext = extOf(name);
  if (Object.hasOwn(IMAGE_TYPES, ext)) return size <= MAX_IMAGE_BYTES ? 'image' : null;
  if (Object.hasOwn(VIDEO_TYPES, ext)) return 'video';
  if (Object.hasOwn(AUDIO_TYPES, ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXTS.has(ext) || TEXT_NAMES.has(name.toLowerCase())) return size <= MAX_TEXT_BYTES ? 'text' : 'text-part';
  return null;
}

/** The { start, end } a Range header asks for, or null for the whole file. Several ranges at once count as none. */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!match || (!match[1] && !match[2])) return null;
  const [first, last] = match.slice(1).map((n) => (n ? Number(n) : null));
  const start = first ?? Math.max(0, size - last);
  const end = first === null || last === null ? size - 1 : Math.min(last, size - 1);
  if (first !== null && last !== null && last < first) return null;
  if (start >= size || (first === null && last === 0)) fail(416, 'That part of the file does not exist.');
  return { start, end };
}

/** What a file, or `part` of it, is sent with. Decided by its name and size only, never by what it says it is. */
function contentHeaders(name, size, download = false, part = null) {
  const found = download ? null : previewKind(name, size);
  const kind = found === 'text-part' ? null : found;
  const length = part ? part.end - part.start + 1 : size;
  const ascii = name.normalize('NFKD').replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return {
    'Content-Type': kind === 'text' ? 'text/plain; charset=utf-8' : kind ? TYPES[extOf(name)] : 'application/octet-stream',
    'Content-Disposition': `${kind ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    'X-Content-Type-Options': 'nosniff',
    // Browsers show a PDF in a viewer of their own, which `sandbox` turns off.
    'Content-Security-Policy': kind === 'pdf' ? "frame-ancestors 'self'" : "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
    'Accept-Ranges': 'bytes',
    ...(part && { 'Content-Range': `bytes ${part.start}-${part.end}/${size}` }),
    ...(Number.isSafeInteger(length) && { 'Content-Length': String(length) }),
  };
}

/* ---------- Folders ---------- */

/** The `roots` list from a config file, checked. Throws when it is wrong. */
function checkRoots(roots, home = os.homedir()) {
  if (!Array.isArray(roots) || !roots.length) throw new Error('files.roots must list at least one { id, label, path }.');
  const seen = new Set();
  return roots.map((root) => {
    const id = root?.id;
    if (typeof id !== 'string' || !ROOT_ID_RE.test(id) || seen.has(id)) throw new Error('Each files.roots entry needs its own id of letters, digits, - and _.');
    seen.add(id);
    const full = typeof root.path === 'string' ? root.path.replace(/^~(?=$|[/\\])/, () => home) : '';
    if (!path.isAbsolute(full) || full.includes('\0')) throw new Error(`files.roots "${id}" needs a full path.`);
    return { id, label: typeof root.label === 'string' && root.label.trim() ? root.label.trim() : path.basename(full) || id, path: path.normalize(full) };
  });
}

const homeRoots = (names, home = os.homedir()) => names.map((name) => ({ id: name.toLowerCase(), label: name, path: path.join(home, name) }));

const absent = (err) => {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
  throw err;
};

/** Lists, opens and saves files inside `roots`. Every path is resolved through its links before it is used. */
function createFileStore({ roots, maxUploadBytes = MAX_UPLOAD_BYTES }) {
  async function present() {
    const found = await Promise.all(roots.map((root) => fs.promises.stat(root.path).then((st) => st.isDirectory(), () => false)));
    return roots.filter((_, i) => found[i]);
  }

  /** The real path behind `full`. Throws when a link leads out of `base`, or to something kept closed. */
  async function resolveInside(base, full) {
    const real = await fs.promises.realpath(full);
    const inner = path.relative(base, real);
    if (inner === '..' || inner.startsWith(`..${path.sep}`) || path.isAbsolute(inner)) fail(403, 'That link leads out of the shared folder.');
    // Also catches short Windows names (SSH~1) and links with an innocent name.
    if (inner && inner.split(path.sep).some(isSecretName)) fail(403, SECRET_MESSAGE);
    return real;
  }

  async function locate(rootId, rel) {
    const parts = splitPath(rel);
    const root = roots.find((r) => r.id === rootId);
    if (!root) fail(404, 'That folder is not shared.');
    const base = await fs.promises.realpath(root.path);
    return { parts, base, real: await resolveInside(base, path.join(base, ...parts)) };
  }

  async function describe(base, dir, dirent) {
    try {
      const full = path.join(dir, dirent.name);
      const st = dirent.isSymbolicLink() ? await fs.promises.stat(await resolveInside(base, full)) : await fs.promises.lstat(full);
      if (!st.isDirectory() && !st.isFile()) return null;
      const isDir = st.isDirectory();
      const preview = isDir ? null : previewKind(dirent.name, st.size);
      return {
        name: dirent.name,
        kind: isDir ? 'dir' : 'file',
        size: isDir ? null : st.size,
        mtimeMs: Math.round(st.mtimeMs),
        ext: isDir ? '' : extOf(dirent.name),
        previewable: preview !== null,
        preview,
      };
    } catch {
      return null; // gone, unreadable, or a link that leads out
    }
  }

  const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare;

  async function list(rootId, rel) {
    const shared = (await present()).map(({ id, label }) => ({ id, label }));
    if (!rootId) return { root: null, roots: shared, path: '', parent: null, entries: [] };
    const { parts, base, real } = await locate(rootId, rel);
    if (!(await fs.promises.stat(real)).isDirectory()) fail(400, 'That is not a folder.');
    const dirents = (await fs.promises.readdir(real, { withFileTypes: true })).filter((d) => isListed(d.name));
    dirents.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || byName(a.name, b.name));
    const truncated = dirents.length > MAX_ENTRIES;
    if (truncated) dirents.length = MAX_ENTRIES;
    const entries = [];
    for (let i = 0; i < dirents.length; i += STAT_BATCH) {
      entries.push(...await Promise.all(dirents.slice(i, i + STAT_BATCH).map((d) => describe(base, real, d))));
    }
    return {
      root: rootId,
      roots: shared,
      path: parts.join('/'),
      parent: parts.length ? parts.slice(0, -1).join('/') : null,
      entries: entries.filter(Boolean).sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || byName(a.name, b.name)),
      ...(truncated && { truncated: true }),
    };
  }

  /** An open file. The caller closes `handle`. */
  async function open(rootId, rel) {
    const { parts, real } = await locate(rootId, rel);
    // Checked before opening too: opening a pipe would wait for someone to write to it.
    if (!(await fs.promises.stat(real)).isFile()) fail(400, 'That is not a file.');
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    const handle = await fs.promises.open(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const st = await handle.stat();
      if (!st.isFile()) fail(400, 'That is not a file.');
      return { handle, name: parts[parts.length - 1], size: st.size };
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  /** Writes next to the final name first, so a broken upload never leaves half a file or harms the old one. */
  async function save(rootId, rel, name, stream, { overwrite = false } = {}) {
    checkName(name);
    const { base, real: dir } = await locate(rootId, rel);
    if (!(await fs.promises.stat(dir)).isDirectory()) fail(400, 'That is not a folder.');
    const target = path.join(dir, name);
    const taken = () => fail(409, `${name} already exists.`);
    const old = await fs.promises.lstat(target).catch(absent);
    if (old && !overwrite) taken();
    if (old && !old.isFile()) fail(409, `${name} already exists and isn't a file.`);
    if (old) await resolveInside(base, target);

    let bytes = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        cb(bytes > maxUploadBytes ? tooLarge(maxUploadBytes) : null, chunk);
      },
    });
    const temp = path.join(dir, `${TEMP_PREFIX}${crypto.randomUUID()}`);
    try {
      await pipeline(stream, limiter, fs.createWriteStream(temp, { flags: 'wx', mode: 0o644 }));
      if (overwrite) {
        if (old) await fs.promises.chmod(temp, old.mode & 0o777);
        await fs.promises.rename(temp, target);
      } else {
        try {
          await fs.promises.link(temp, target); // unlike a rename, fails when the name was taken meanwhile
        } catch (err) {
          if (err.code === 'EEXIST' || await fs.promises.lstat(target).catch(absent)) taken();
          await fs.promises.rename(temp, target); // this disk has no hard links
        }
      }
    } finally {
      await fs.promises.rm(temp, { force: true }).catch(() => {});
    }
    return { ok: true, name, size: bytes, replaced: Boolean(old) };
  }

  return { list, open, save, maxUploadBytes };
}

/* ---------- Over HTTP ---------- */

const tooLarge = (max) => Object.assign(new Error(`Files can be up to ${Math.floor(max / 1024 / 1024)} MB.`), { status: 413 });

/** Refuses an upload by the size it announces, while there is still a connection to answer on. */
function checkUploadSize(req, max) {
  if (Number(req.headers['content-length']) > max) throw tooLarge(max);
}

/** A status and a sentence for any error, without the full path that Node's own messages contain. */
function explain(err) {
  if (err.status) return { status: err.status, error: err.message };
  switch (err.code) {
    case 'ENOENT':
    case 'ENOTDIR': return { status: 404, error: "That file or folder isn't there anymore." };
    case 'EACCES':
    case 'EPERM':
      return {
        status: 403,
        error: process.platform === 'darwin'
          ? 'macOS blocked this. Allow Fleet’s node in System Settings > Privacy & Security > Files and Folders.'
          : 'This computer blocked access to that.',
      };
    case 'EBUSY': return { status: 409, error: 'That file is in use.' };
    case 'ELOOP': return { status: 403, error: 'That link leads nowhere.' };
    case 'ENOSPC': return { status: 507, error: 'The disk is full.' };
    default: return { status: 500, error: 'Could not do that with this file or folder.' };
  }
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

/** Answers 'list', 'content' or 'upload' from `store`. Whoever calls it has checked who is asking. */
async function answerFiles(store, action, req, res, params) {
  try {
    const root = params.get('root') || '';
    const rel = params.get('path') || '';
    if (action === 'list') return sendJson(res, 200, await store.list(root, rel));
    if (action === 'upload') {
      checkUploadSize(req, store.maxUploadBytes);
      return sendJson(res, 200, await store.save(root, rel, params.get('name') || '', req, { overwrite: params.get('overwrite') === '1' }));
    }
    const { handle, name, size } = await store.open(root, rel);
    try {
      const part = parseRange(req.headers.range, size);
      const { start, end } = part || { start: 0, end: size - 1 };
      res.writeHead(part ? 206 : 200, contentHeaders(name, size, params.get('download') === '1', part));
      if (size > 0) await pipeline(handle.createReadStream({ start, end, autoClose: false }), res);
      else res.end();
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const { status, error } = explain(err);
    sendJson(res, status, { error });
  }
}

/* ---------- The PC agent ---------- */

const cleanIp = (ip) => String(ip || '').trim().toLowerCase().replace(/^::ffff:/, '');
const ownAddresses = () => Object.values(os.networkInterfaces()).flat().map((i) => cleanIp(i.address));

/** Why a request to any part of the agent is refused, or null. */
function callerRefusal(req, devices, own = ownAddresses()) {
  const ip = cleanIp(req.socket?.remoteAddress);
  if (!own.includes(ip) && !devices.map(cleanIp).includes(ip)) {
    return 'Allow the Hub on this PC first: add its Tailscale address to "devices" in files.json, next to the PC agent.';
  }
  // A website can point its own name here (DNS rebinding), so it can't reach the agent by one.
  let host;
  try { host = new URL(`http://${req.headers.host || ''}`).hostname.replace(/^\[|\]$/g, ''); } catch { return 'Wrong address.'; }
  return own.includes(host) || !/[.:]/.test(host) || host.endsWith('.ts.net') ? null : 'Wrong address.';
}

/** The same for files, which also need a header that a web page open on the Hub's computer can't send. */
function agentRefusal(req, devices, own) {
  const refused = callerRefusal(req, devices, own);
  if (refused) return refused;
  return req.headers['x-fleet-action'] === '1' ? null : 'Missing X-Fleet-Action header.';
}

function readSettings(settingsFile) {
  let raw;
  try {
    raw = fs.readFileSync(settingsFile, 'utf8');
  } catch {
    return { devices: [] };
  }
  const { devices = [], roots } = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(devices)) throw new Error('devices must be a list.');
  return { devices, roots };
}

/** Checks every request to the agent against files.json. Returns why it is refused, or null. */
function createAgentGuard({ settingsFile = path.join(__dirname, 'files.json'), own } = {}) {
  return (req) => {
    try {
      return callerRefusal(req, readSettings(settingsFile).devices, own);
    } catch (err) {
      console.error('[pc-dashboard] files.json is wrong:', err.message);
      return 'files.json on the PC has a mistake in it.';
    }
  };
}

/** The agent's /files, /files/content and /files/upload. Resolves to false for any other request. */
function createAgentFiles({ settingsFile = path.join(__dirname, 'files.json'), home = os.homedir(), own, maxUploadBytes } = {}) {
  function settings() {
    const { devices, roots } = readSettings(settingsFile);
    return { devices, roots: roots === undefined ? homeRoots(WINDOWS_FOLDERS, home) : checkRoots(roots, home) };
  }

  return async function handleFiles(req, res) {
    const [urlPath, query = ''] = (req.url || '/').split('?');
    const action = { 'GET /files': 'list', 'GET /files/content': 'content', 'POST /files/upload': 'upload' }[`${req.method} ${urlPath}`];
    if (!action) return false;
    res.setHeader('X-Fleet-Files', '1'); // tells the Hub that a 404 is about a file, not an old agent
    let current;
    try {
      current = settings();
    } catch (err) {
      console.error('[pc-dashboard] files.json is wrong:', err.message);
      sendJson(res, 500, { error: 'files.json on the PC has a mistake in it.' });
      return true;
    }
    const refused = agentRefusal(req, current.devices, own);
    if (refused) sendJson(res, 403, { error: refused });
    else await answerFiles(createFileStore({ roots: current.roots, maxUploadBytes }), action, req, res, new URLSearchParams(query));
    return true;
  };
}

module.exports = {
  agentRefusal,
  answerFiles,
  checkName,
  checkRoots,
  checkUploadSize,
  contentHeaders,
  createAgentFiles,
  createAgentGuard,
  createFileStore,
  explain,
  homeRoots,
  isSecretName,
  previewKind,
  sendJson,
  splitPath,
};
