// Shows TailRemote's page inside Fleet on a phone. Only the page and its requests pass through here;
// video, sound and input go straight between the phone and the machine.
//
// TailRemote has no password and sees every request here as coming from this Mac, so allowed() decides who gets in.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ADDED = {
  '/__fleet/connect.css': { file: new URL('./screen-connect.css', import.meta.url), type: 'text/css; charset=utf-8' },
  '/__fleet/connect.js': { file: new URL('./screen-connect.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/__fleet/phone.css': { file: new URL('./screen-phone.css', import.meta.url), type: 'text/css; charset=utf-8' },
  '/__fleet/keys.js': { file: new URL('./screen-keys.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/__fleet/trackpad.js': { file: new URL('./screen-trackpad.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/__fleet/unlock.js': { file: new URL('./screen-unlock.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/__fleet/phone.js': { file: new URL('./screen-phone.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
};
const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const addedTags = (name) => '<link rel="stylesheet" href="/__fleet/connect.css"><link rel="stylesheet" href="/__fleet/phone.css">'
  + `<script defer src="/__fleet/connect.js" data-machine="${escapeHtml(name)}"></script><script type="module" src="/__fleet/phone.js"></script>`;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_SETTINGS_BYTES = 1024 * 1024;
const MAX_UNLOCK_BYTES = 1024;
// The requests where the page picks the picture's size and frame rate.
const PICTURE_RE = /^\/api\/(?:offer|sessions\/[^/?]+\/(?:stream|display))(?:\?|$)/;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PASS_ON = new Set(['accept', 'accept-language', 'content-type', 'content-length', 'range', 'user-agent']);
const NOT_BACK = new Set(['connection', 'keep-alive', 'transfer-encoding', 'x-frame-options', 'content-security-policy', 'set-cookie', 'strict-transport-security']);

/** A machine's `remote.phone` block, checked. Undefined when it isn't set up. Throws when it is wrong. */
export function phoneScreen(machine) {
  const phone = machine?.remote?.phone;
  if (!phone) return undefined;
  const fail = (text) => { throw new Error(`${machine.id}: remote.phone.${text}`); };
  let url;
  try { url = new URL(phone.url); } catch { fail('url must be a web address.'); }
  if (url.protocol !== 'https:' || url.username || url.password) fail('url must start with https:// and hold no sign-in.');
  if (!Number.isInteger(phone.port) || phone.port < 1024 || phone.port > 65535) fail('port must be from 1024 to 65535.');
  if (!Array.isArray(phone.devices) || !phone.devices.length || !phone.devices.every((ip) => net.isIP(ip))) {
    fail('devices must list the Tailscale addresses that may open the screen.');
  }
  if (machine.type === 'local-mac' && !net.isIPv4(machine.tailscaleIp)) fail("needs the machine's tailscaleIp.");
  return { origin: url.origin, port: phone.port, devices: phone.devices };
}

const TAILREMOTE_SETTINGS = path.join(os.homedir(), 'Library/Application Support/TailRemote/settings.json');

/**
 * TailRemote's Direct Network on this Mac as { port, token }, or null when it is off.
 * Read every time, so a new passcode works at once and is kept nowhere else.
 */
export function readDirect(file = TAILREMOTE_SETTINGS) {
  try {
    const { enabled, port, token } = JSON.parse(fs.readFileSync(file, 'utf8')).directNetwork;
    return enabled === true && Number.isInteger(port) && /^[\w-]+$/.test(token) ? { port, token } : null;
  } catch {
    return null;
  }
}

/** Keeps a phone's picture at HD and 30 fps. The page asks for 4K at the phone's full frame rate. Smaller choices, such as Data Saver, stay. */
export function phonePicture(text) {
  let body;
  try { body = JSON.parse(text); } catch { return text; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return text;
  if (typeof body.fps === 'number') body.fps = Math.min(body.fps, 30);
  const { maxWidth: w, maxHeight: h } = body;
  if (typeof w === 'number' && typeof h === 'number') {
    const [maxW, maxH] = h > w ? [1080, 1920] : [1920, 1080];
    body.maxWidth = w > 0 ? Math.min(w, maxW) : maxW; // 0 means no limit
    body.maxHeight = h > 0 ? Math.min(h, maxH) : maxH;
  }
  return JSON.stringify(body);
}

const originHostCache = new Map();
function hostOfOrigin(origin) {
  let host = originHostCache.get(origin);
  if (host === undefined) {
    host = new URL(origin).host;
    if (originHostCache.size >= 64) originHostCache.clear();
    originHostCache.set(origin, host);
  }
  return host;
}

/** Why a request is refused, or null. Tailscale Serve sets X-Forwarded-For itself, so a device can't pick its own. */
export function refusal(req, { origin, devices }) {
  const h = req.headers;
  if (!LOOPBACK.has(req.socket?.remoteAddress)) return 'Only Tailscale Serve may connect.';
  if (h['tailscale-funnel-request'] !== undefined) return 'Not open to the internet.';
  if (!devices.includes(h['x-forwarded-for'])) return 'This device may not open the screen.';
  if (h.host !== hostOfOrigin(origin)) return 'Wrong address.';
  if (h['sec-fetch-site'] === 'cross-site') return 'Cross-site request.';
  if (req.method !== 'GET' && req.method !== 'HEAD' && h.origin !== origin) return 'Cross-origin request.';
  return null;
}

const addedCache = new Map(); // reqUrl -> { mtimeMs, size, etag, data }

function etagMatches(req, etag) {
  const inm = req.headers['if-none-match'];
  if (!inm || !etag) return false;
  const clean = (s) => s.trim().replace(/^W\//, '');
  const target = clean(etag);
  return inm.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || clean(t) === target;
  });
}

/**
 * `own` is for the Hub's own Mac, as { ip, direct }. TailRemote refuses viewers on its own Mac, and through here a phone
 * looks like one, so it goes through Direct Network instead. `ip` tells it where the phone can reach the video.
 * `unlock` is for a PC Fleet may unlock, as { state, redeem, hold }; see unlock.mjs.
 */
export function createScreenProxy({ upstream, origin, devices, name = '', own, unlock }) {
  const tags = addedTags(name);
  const target = own ? new URL('http://127.0.0.1') : new URL(upstream);
  const client = target.protocol === 'https:' ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 16 });
  // Fleet runs on the same host, on another port.
  const { protocol, hostname } = new URL(origin);
  const policy = `frame-ancestors ${protocol}//${hostname}:*`;

  const plain = (res, status, text) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': policy });
    res.end(text);
  };

  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  /** The page asks for the PIN with a ticket Fleet gave it, and renews the hold while it is open. */
  async function answerUnlock(req, res) {
    try {
      if (req.method === 'GET' && req.url === '/__fleet/lock') return json(res, 200, await unlock.state());
      if (req.method !== 'POST') return json(res, 405, { error: 'Wrong method.' });
      let text = '';
      for await (const part of req) {
        text += part;
        if (text.length > MAX_UNLOCK_BYTES) return json(res, 413, { error: 'The request is too large.' });
      }
      if (req.url === '/__fleet/hold') {
        await unlock.hold();
        return json(res, 200, { ok: true });
      }
      let ticket;
      try { ({ ticket } = JSON.parse(text)); } catch { return json(res, 400, { error: 'Invalid JSON.' }); }
      return json(res, 200, { pin: await unlock.redeem(ticket) });
    } catch (err) {
      if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : 'Something went wrong.' });
    }
  }

  const server = http.createServer((req, res) => {
    const reason = refusal(req, { origin, devices });
    if (reason) {
      req.resume();
      return plain(res, 403, reason);
    }
    if (Object.hasOwn(ADDED, req.url)) {
      const { file, type } = ADDED[req.url];
      fs.promises.stat(file).then(async (st) => {
        let entry = addedCache.get(req.url);
        if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
          const data = await fs.promises.readFile(file);
          entry = { mtimeMs: st.mtimeMs, size: st.size, etag: `W/"${st.size}-${Math.trunc(st.mtimeMs)}"`, data };
          addedCache.set(req.url, entry);
        }
        const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: entry.etag };
        if (etagMatches(req, entry.etag)) {
          res.writeHead(304, headers);
          return res.end();
        }
        headers['Content-Length'] = String(entry.data.length);
        res.writeHead(200, headers);
        res.end(entry.data);
      }).catch(() => {
        addedCache.delete(req.url);
        plain(res, 500, 'File missing.');
      });
      return;
    }
    if (unlock && ['/__fleet/lock', '/__fleet/hold', '/__fleet/unlock'].includes(req.url)) return void answerUnlock(req, res);
    // A full address here would replace the machine's own.
    if (!req.url.startsWith('/')) return plain(res, 400, 'Bad address.');

    const direct = own?.direct();
    if (own && !direct) return plain(res, 503, 'Viewing this Mac is off. Turn on View on phone under Controls on its page in Fleet.');
    const host = own ? `${own.ip}:${direct.port}` : target.host;
    const headers = { host, 'accept-encoding': 'identity' };
    for (const [name, value] of Object.entries(req.headers)) {
      if (PASS_ON.has(name) || (name.startsWith('x-') && !name.startsWith('x-forwarded') && name !== 'x-real-ip')) headers[name] = value;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') headers.origin = `${target.protocol}//${host}`;
    if (own) headers.cookie = `tr_direct=${direct.token}`;

    const out = client.request({
      agent, hostname: target.hostname, port: own ? direct.port : target.port, method: req.method, path: req.url, headers,
    }, (reply) => {
      const back = Object.fromEntries(Object.entries(reply.headers).filter(([name]) => !NOT_BACK.has(name)));
      back['content-security-policy'] = policy;
      reply.on('error', () => res.destroy());
      const isPage = req.method === 'GET' && /^text\/html\b/i.test(back['content-type'] || '') && !back['content-encoding'];
      if (!isPage) {
        res.writeHead(reply.statusCode, back);
        return reply.pipe(res);
      }
      const chunks = [];
      let size = 0;
      reply.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_PAGE_BYTES) {
          out.destroy();
          return plain(res, 502, 'The page is too large.');
        }
        chunks.push(chunk);
      });
      reply.on('end', () => {
        if (res.headersSent) return;
        const page = Buffer.concat(chunks).toString('utf8').replace('</head>', () => `${tags}</head>`);
        delete back.etag;
        back['content-length'] = Buffer.byteLength(page);
        res.writeHead(reply.statusCode, back);
        res.end(page);
      });
    });
    out.setTimeout(60_000, () => out.destroy(new Error('timeout')));
    out.on('error', () => plain(res, 502, "The screen isn't answering."));
    res.on('close', () => { if (!res.writableFinished) out.destroy(); });
    if (req.method !== 'POST' || !PICTURE_RE.test(req.url)) return req.pipe(out);
    const parts = [];
    let bytes = 0;
    req.on('data', (part) => {
      bytes += part.length;
      if (bytes <= MAX_SETTINGS_BYTES) return parts.push(part);
      plain(res, 413, 'The request is too large.');
      out.destroy();
    });
    req.on('end', () => {
      if (out.destroyed) return;
      const body = Buffer.from(phonePicture(Buffer.concat(parts).toString('utf8')));
      out.setHeader('content-length', body.length);
      out.end(body);
    });
  });
  server.on('close', () => agent.destroy());
  return server;
}

/** Starts one proxy per machine that has `remote.phone`. A wrong block or busy port is logged and left out. */
export async function startScreenProxies(machines, unlocker) {
  const servers = new Map();
  for (const machine of machines) {
    try {
      const phone = phoneScreen(machine);
      if (!phone) continue;
      const own = machine.type === 'local-mac' ? { ip: machine.tailscaleIp, direct: readDirect } : undefined;
      const { id } = machine;
      const unlock = unlocker?.has(id) ? { state: () => unlocker.state(id), redeem: (ticket) => unlocker.redeem(id, ticket), hold: () => unlocker.hold(id) } : undefined;
      const server = createScreenProxy({ upstream: new URL(machine.remote.url).origin, name: machine.name ?? machine.id, own, unlock, ...phone });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(phone.port, '127.0.0.1', resolve);
      });
      servers.set(machine.id, server);
    } catch (err) {
      console.error(`[screen] ${err.message}`);
    }
  }
  return servers;
}
