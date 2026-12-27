// Shows TailRemote's page inside Fleet on a phone. Only the page and its requests pass through here;
// video, sound and input go straight between the phone and the machine.
//
// TailRemote has no password and sees every request here as coming from this Mac, so allowed() decides who gets in.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const ADDED = {
  '/__fleet/phone.css': { file: new URL('./screen-phone.css', import.meta.url), type: 'text/css; charset=utf-8' },
  '/__fleet/phone.js': { file: new URL('./screen-phone.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
};
const ADDED_TAGS = '<link rel="stylesheet" href="/__fleet/phone.css"><script type="module" src="/__fleet/phone.js"></script>';
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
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
  return { origin: url.origin, port: phone.port, devices: phone.devices };
}

/** Why a request is refused, or null. Tailscale Serve sets X-Forwarded-For itself, so a device can't pick its own. */
export function refusal(req, { origin, devices }) {
  const h = req.headers;
  if (!LOOPBACK.has(req.socket?.remoteAddress)) return 'Only Tailscale Serve may connect.';
  if (h['tailscale-funnel-request'] !== undefined) return 'Not open to the internet.';
  if (!devices.includes(h['x-forwarded-for'])) return 'This device may not open the screen.';
  if (h.host !== new URL(origin).host) return 'Wrong address.';
  if (h['sec-fetch-site'] === 'cross-site') return 'Cross-site request.';
  if (req.method !== 'GET' && req.method !== 'HEAD' && h.origin !== origin) return 'Cross-origin request.';
  return null;
}

export function createScreenProxy({ upstream, origin, devices }) {
  const target = new URL(upstream);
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

  const server = http.createServer((req, res) => {
    const reason = refusal(req, { origin, devices });
    if (reason) {
      req.resume();
      return plain(res, 403, reason);
    }
    if (Object.hasOwn(ADDED, req.url)) {
      const { file, type } = ADDED[req.url];
      return fs.readFile(file, (err, data) => {
        if (err) return plain(res, 500, 'File missing.');
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        res.end(data);
      });
    }
    // A full address here would replace the machine's own.
    if (!req.url.startsWith('/')) return plain(res, 400, 'Bad address.');

    const headers = { host: target.host, 'accept-encoding': 'identity' };
    for (const [name, value] of Object.entries(req.headers)) {
      if (PASS_ON.has(name) || (name.startsWith('x-') && !name.startsWith('x-forwarded') && name !== 'x-real-ip')) headers[name] = value;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') headers.origin = target.origin;

    const out = client.request({
      agent, hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers,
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
        const page = Buffer.concat(chunks).toString('utf8').replace('</head>', `${ADDED_TAGS}</head>`);
        delete back.etag;
        back['content-length'] = Buffer.byteLength(page);
        res.writeHead(reply.statusCode, back);
        res.end(page);
      });
    });
    out.setTimeout(60_000, () => out.destroy(new Error('timeout')));
    out.on('error', () => plain(res, 502, "The screen isn't answering."));
    res.on('close', () => { if (!res.writableFinished) out.destroy(); });
    req.pipe(out);
  });
  server.on('close', () => agent.destroy());
  return server;
}

/** Starts one proxy per machine that has `remote.phone`. A wrong block or busy port is logged and left out. */
export async function startScreenProxies(machines) {
  const servers = new Map();
  for (const machine of machines) {
    try {
      const phone = phoneScreen(machine);
      if (!phone) continue;
      const server = createScreenProxy({ upstream: new URL(machine.remote.url).origin, ...phone });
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
