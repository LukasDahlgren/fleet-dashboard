// Files inside Fleet: browse, preview, download and upload in a few folders on each machine.
//
// Whoever gets past filesRefusal() can read and replace files there, so it is open to the same devices as the
// terminal unless config.json has its own `files` block. What counts as inside a folder, and which names stay
// closed, is decided in agent-win/files.js, which the PC agent runs too.
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import shared from '../agent-win/files.js';
import { terminalAccess, terminalRefusal } from './terminal-live.mjs';

const { answerFiles, checkName, checkRoots, checkUploadSize, contentHeaders, createFileStore, explain, homeRoots, sendJson, splitPath } = shared;

// Put non-TCC folders (code, Projects) before macOS Privacy-protected folders so opening Files never stalls on TCC.
const MAC_FOLDERS = ['code', 'Projects', 'Desktop', 'Downloads', 'Documents'];
const TCC_PROTECTED_NAMES = new Set(['desktop', 'downloads', 'documents']);
const TCC_PROBE_TIMEOUT_MS = 1500;
const TCC_OK_TTL_MS = 5 * 60_000;
const TCC_FAIL_TTL_MS = 15_000;
const tccProbeCache = new Map(); // dir -> { at, ok, error }
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const STREAM_IDLE_MS = 10 * 60_000; // a paused video stops reading for a while
const MAX_AGENT_JSON_BYTES = 8 * 1024 * 1024;
const ROUTE_RE = /^\/api\/machines\/([a-zA-Z0-9_-]+)\/files(?:\/(content|upload))?$/;

function isMacTccFolder(dir, home) {
  if (process.platform !== 'darwin' || !dir || !home || home !== os.homedir()) return false;
  const rel = path.relative(home, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return TCC_PROTECTED_NAMES.has(rel.split(path.sep)[0].toLowerCase());
}

/**
 * Probes a macOS TCC-protected folder (Desktop/Downloads/Documents) in a short-lived child process so a
 * waiting TCC permission prompt never freezes the Hub's own libuv threadpool (which serves static files too).
 */
function probeMacFolder(dir) {
  const cached = tccProbeCache.get(dir);
  if (cached && Date.now() - cached.at < (cached.ok ? TCC_OK_TTL_MS : TCC_FAIL_TTL_MS)) {
    return Promise.resolve(cached);
  }
  return new Promise((resolve) => {
    execFile(process.execPath, ['-e', 'require("node:fs").readdirSync(process.argv[1])', dir], { timeout: TCC_PROBE_TIMEOUT_MS }, (err) => {
      const result = err
        ? {
            at: Date.now(),
            ok: false,
            error: err.killed || err.signal === 'SIGTERM'
              ? 'macOS is waiting for folder permission on this Mac. Allow Node in Privacy & Security → Files and Folders, or browse code.'
              : 'macOS denied access to this folder. Allow Node in Privacy & Security → Files and Folders.',
          }
        : { at: Date.now(), ok: true, error: null };
      tccProbeCache.set(dir, result);
      resolve(result);
    });
  });
}

/* ---------- Who may use it ---------- */

/**
 * The `files` block, checked: { devices, roots }, or null when files are off. Throws when it is wrong.
 * Left out, `true`, or without `devices`, it follows the terminal's devices.
 */
export function filesAccess(block, fallbackTerminalBlock) {
  if (block === false || block === null) return null;
  const own = block === undefined || block === true ? {} : block;
  if (typeof own !== 'object' || Array.isArray(own)) throw new Error('files must be true, false or { devices, roots }.');
  let access;
  if (own.devices === undefined) access = terminalAccess(fallbackTerminalBlock);
  else {
    try {
      access = terminalAccess({ devices: own.devices });
    } catch {
      throw new Error('files.devices must list the Tailscale addresses that may browse files.');
    }
  }
  const roots = own.roots === undefined ? null : checkRoots(own.roots);
  return access?.devices.length ? { devices: access.devices, roots } : null;
}

/** Why a request is refused, or null. The checks are the terminal's own, so the two can't drift apart. */
export function filesRefusal(req, access, opts = {}) {
  if (!access) return 'Files are turned off.';
  const refused = terminalRefusal(req, access, opts);
  return refused && refused.replace('use the terminal', 'browse files');
}

/** Same rule as the Hub's other changes: a header no other site can send, and an Origin that matches. */
function changeRefusal(req) {
  if (req.headers['x-fleet-action'] !== '1') return 'Missing X-Fleet-Action header.';
  const { origin, host } = req.headers;
  if (!origin) return null;
  // filesRefusal() has already checked Host. Only Tailscale Serve, on this Mac, sets the forwarded one.
  const fromHere = /^(?:::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket?.remoteAddress || '');
  const forwarded = fromHere ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() : '';
  try {
    return [host, forwarded].includes(new URL(origin).host) ? null : 'Cross-origin request rejected.';
  } catch {
    return 'Invalid Origin header.';
  }
}

/* ---------- The PC ---------- */

const agentError = (message) => Object.assign(new Error(message), { status: 502 });

function askAgent(machine, action, req, res, params, timeoutMs) {
  const target = new URL(`${machine.agentUrl.replace(/\/+$/, '')}/files${action === 'list' ? '' : `/${action}`}`);
  for (const key of ['root', 'path', 'name', 'overwrite', 'download']) {
    if (params.has(key)) target.searchParams.set(key, params.get(key));
  }
  const headers = { 'X-Fleet-Action': '1' };
  if (action === 'upload') {
    headers['Content-Type'] = 'application/octet-stream';
    if (req.headers['content-length'] !== undefined) headers['Content-Length'] = req.headers['content-length'];
  }
  if (action === 'content' && req.headers.range) headers.Range = req.headers.range;
  return new Promise((resolve, reject) => {
    const out = (target.protocol === 'https:' ? https : http).request(target, { method: req.method, headers, timeout: timeoutMs });
    out.on('timeout', () => out.destroy(new Error('Timed out')));
    out.on('error', () => reject(agentError(`${machine.name || machine.id} isn't answering.`)));
    out.once('response', (reply) => {
      if (action === 'content' && [200, 206].includes(reply.statusCode)) out.setTimeout(STREAM_IDLE_MS);
      resolve(reply);
    });
    res.once('close', () => out.destroy()); // done, or the phone went away
    if (action === 'upload') req.pipe(out);
    else out.end();
  });
}

async function readAgentJson(reply) {
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of reply) {
      bytes += chunk.length;
      if (bytes > MAX_AGENT_JSON_BYTES) throw new Error('Too long');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw agentError('The agent sent an answer Fleet could not read.');
  }
}

async function answerFromAgent(machine, action, req, res, params, { timeoutMs, maxUploadBytes }) {
  try {
    // The agent checks all of this again. Doing it here too means a mistake there is not enough.
    const parts = splitPath(params.get('path'));
    if (action === 'upload') {
      checkName(params.get('name') || '');
      checkUploadSize(req, maxUploadBytes);
    }
    if (action === 'content' && !parts.length) throw Object.assign(new Error('That is not a file.'), { status: 400 });
    const reply = await askAgent(machine, action, req, res, params, timeoutMs);
    if (reply.headers['x-fleet-files'] !== '1') {
      reply.resume();
      return sendJson(res, 501, { supported: false, error: machine.type === 'remote-mac' ? 'Update the Mac agent to browse files.' : 'Update PC agent to browse Windows files.' });
    }
    if (action !== 'content' || ![200, 206].includes(reply.statusCode)) return sendJson(res, reply.statusCode, await readAgentJson(reply));
    let part = null;
    let size = reply.headers['content-length'] === undefined ? NaN : Number(reply.headers['content-length']);
    if (reply.statusCode === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(reply.headers['content-range'] || '');
      if (!range) throw agentError('The agent sent an answer Fleet could not read.');
      part = { start: Number(range[1]), end: Number(range[2]) };
      size = Number(range[3]);
    }
    res.writeHead(part ? 206 : 200, contentHeaders(parts[parts.length - 1], size, params.get('download') === '1', part));
    await pipeline(reply, res);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const { status, error } = explain(err);
    sendJson(res, status, { error });
  }
}

/* ---------- Routes ---------- */

/**
 * Answers /api/files/status and /api/machines/:id/files, /files/content and /files/upload.
 * Resolves to true when it answered, false when the request is for something else.
 */
export function createFilesHandler({
  access,
  hosts = [],
  machines = [],
  own,
  home = os.homedir(),
  maxUploadBytes = MAX_UPLOAD_BYTES,
  agentTimeoutMs = 15_000,
}) {
  const roots = access?.roots || homeRoots(MAC_FOLDERS, home);
  const store = createFileStore({ roots, maxUploadBytes });

  return async function handleFiles(req, res, url) {
    let at = url;
    if (!(at instanceof URL)) {
      try { at = new URL(req.url, 'http://fleet'); } catch { return false; }
    }
    if (req.method === 'GET' && at.pathname === '/api/files/status') {
      sendJson(res, 200, { allowed: !filesRefusal(req, access, { hosts, own }) });
      return true;
    }
    const match = at.pathname.match(ROUTE_RE);
    if (!match) return false;
    const [, id, action = 'list'] = match;
    if (req.method !== (action === 'upload' ? 'POST' : 'GET')) return false;

    const refused = filesRefusal(req, access, { hosts, own }) || (action === 'upload' && changeRefusal(req));
    const machine = !refused && machines.find((m) => m.id === id);
    if (refused) sendJson(res, 403, { error: refused });
    else if (!machine) sendJson(res, 404, { error: `Unknown machine: ${id}` });
    else if (machine.type === 'local-mac') {
      const rootId = at.searchParams.get('root');
      const targetRoot = rootId && roots.find((r) => r.id === rootId);
      if (targetRoot && isMacTccFolder(targetRoot.path, home)) {
        const probe = await probeMacFolder(targetRoot.path);
        if (!probe.ok) {
          sendJson(res, 403, { error: probe.error });
          return true;
        }
      }
      await answerFiles(store, action, req, res, at.searchParams);
    } else if ((machine.type === 'remote-win' || machine.type === 'remote-mac') && machine.agentUrl) {
      await answerFromAgent(machine, action, req, res, at.searchParams, { timeoutMs: agentTimeoutMs, maxUploadBytes });
    } else sendJson(res, 501, { supported: false, error: "Fleet can't browse files on this machine." });
    return true;
  };
}
