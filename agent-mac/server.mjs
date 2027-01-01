// Mac agent: status, terminal, files, apps, sleep, keep-awake, and Screen for another Mac in the fleet.
// Answers only this Mac and the devices in files.json. Never binds to 0.0.0.0.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { collectMacStatus, setKeepAwake, sleepMac, cleanupMacMetrics } from './metrics.mjs';
import { closeMacApp, listMacApps, openMacApp } from './apps.mjs';
import { createAgentTerminal } from './terminal.mjs';
import { installOrUpdateMac } from './tailremote.mjs';

const require = createRequire(import.meta.url);
const { createAgentFiles, createAgentGuard } = require('./files.js');

const AGENT_VERSION = 1;
const PORT = Number(process.env.MAC_AGENT_PORT || process.env.FLEET_MAC_AGENT_PORT || 8787);
const LOCAL_ONLY = process.argv.includes('--local');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_FILE = process.env.FLEET_AGENT_FILES || path.join(__dirname, 'files.json');

const handleFiles = createAgentFiles({ settingsFile: SETTINGS_FILE });
const refuse = createAgentGuard({ settingsFile: SETTINGS_FILE });
const terminal = createAgentTerminal();

const APPS_CACHE_TTL_MS = 60_000;
let appsCache = { at: 0, apps: null };
let inFlightApps = null;

function run(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

async function getTailscaleIp() {
  const res = await run('tailscale', ['ip', '-4'], 4000);
  if (!res.ok) return null;
  const ip = res.stdout.trim().split(/\r?\n/)[0];
  return /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip) ? ip : null;
}

async function waitForBindHost() {
  if (LOCAL_ONLY) return '127.0.0.1';
  while (true) {
    const ip = await getTailscaleIp();
    if (ip) return ip;
    console.log('[mac-agent] Waiting for Tailscale IPv4...');
    await new Promise((r) => setTimeout(r, 3000));
  }
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 4096) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function verifyMutation(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) return 'Cross-origin request rejected.';
    } catch {
      return 'Invalid Origin header.';
    }
  }
  return null;
}

function actionGuard(req) {
  return req.headers['x-fleet-action'] === '1' ? verifyMutation(req) : 'Missing X-Fleet-Action header.';
}

async function listApps({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && appsCache.apps && now - appsCache.at < APPS_CACHE_TTL_MS) {
    return appsCache.apps;
  }
  if (!fresh && inFlightApps) return inFlightApps;
  const job = listMacApps()
    .then((apps) => {
      appsCache = { at: Date.now(), apps };
      return apps;
    })
    .finally(() => {
      if (inFlightApps === job) inFlightApps = null;
    });
  inFlightApps = job;
  return job;
}

async function machineStatus() {
  const status = await collectMacStatus({
    id: 'mac',
    name: os.hostname(),
    role: 'Mac',
  });
  return { ...status, agentVersion: AGENT_VERSION };
}

async function start() {
  const host = await waitForBindHost();
  if (host === '0.0.0.0' || host === '::') {
    throw new Error('The Mac agent must not bind to every interface.');
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (await handleFiles(req, res)) return;
    const refused = refuse(req);
    if (refused) {
      req.resume();
      return sendJson(res, 403, { error: refused });
    }

    if (await terminal.handle(req, res)) return;

    if (req.method === 'GET' && (urlPath === '/api/status' || urlPath === '/api/local-mac')) {
      try {
        return sendJson(res, 200, await machineStatus());
      } catch (err) {
        return sendJson(res, 500, { error: String(err.message || err) });
      }
    }

    if (req.method === 'GET' && urlPath === '/api/apps') {
      try {
        const fresh = (req.url || '').includes('fresh=1');
        return sendJson(res, 200, { apps: await listApps({ fresh }) });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/apps') {
      const guard = verifyMutation(req);
      if (guard) return sendJson(res, 403, { error: guard });
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      if (!body || (body.action !== 'open' && body.action !== 'close')) {
        return sendJson(res, 400, { error: 'Action must be "open" or "close".' });
      }
      try {
        let app = (await listApps()).find((a) => a.id === body.id);
        if (!app) app = (await listApps({ fresh: true })).find((a) => a.id === body.id);
        if (!app) return sendJson(res, 404, { error: 'That app is no longer installed.' });
        const result = body.action === 'open' ? await openMacApp(app) : await closeMacApp(app);
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/keep-awake') {
      const guard = actionGuard(req);
      if (guard) return sendJson(res, 403, { error: guard });
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      if (typeof body?.enabled !== 'boolean') return sendJson(res, 400, { error: 'enabled must be true or false.' });
      return sendJson(res, 200, { ok: true, ...setKeepAwake(body.enabled) });
    }

    if (req.method === 'POST' && urlPath === '/api/power') {
      const guard = actionGuard(req);
      if (guard) return sendJson(res, 403, { error: guard });
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      if (body?.action !== 'sleep') return sendJson(res, 400, { error: 'Action must be "sleep".' });
      return sendJson(res, 200, { ok: true, message: 'Putting this Mac to sleep…', ...sleepMac() });
    }

    if (req.method === 'POST' && urlPath === '/api/screen') {
      const guard = actionGuard(req);
      if (guard) return sendJson(res, 403, { error: guard });
      try { await readJsonBody(req); } catch { return sendJson(res, 400, { error: 'Invalid JSON body.' }); }
      try {
        const result = await installOrUpdateMac();
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 502, { error: String(err.message || err) });
      }
    }

    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(PORT, host, () => {
    console.log(`[mac-agent] Agent v${AGENT_VERSION} listening on http://${host}:${PORT}`);
  });

  const shutdown = () => {
    terminal.stop();
    cleanupMacMetrics();
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('[mac-agent] Fatal startup error:', err);
  process.exit(1);
});
