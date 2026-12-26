import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { collectMacStatus, setKeepAwake, cleanupMacMetrics } from './mac-metrics.mjs';
import { sendWakeOnLan } from './wol.mjs';
import { createPrefsStore, validatePrefs } from './prefs.mjs';
import { closeMacApp, listMacApps, openMacApp, resolveApps } from './apps.mjs';
import { aggregateProcesses, resolvePinned, topUnpinned } from './processes.mjs';
import { evaluateAutoShutdown, validateAutoShutdownInput } from './automation.mjs';
import {
  buildDropTargets,
  canDeleteDropItem,
  canViewDropItem,
  createDropStore,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  detectClientDevice,
  isInlineSafeImage,
  isTailscaleIp,
  normalizeIp,
  parseTailscaleStatus,
  sanitizeFileName,
} from './drop.mjs';
import { createPushStore } from './push.mjs';
import { createAccountStore } from './accounts.mjs';
import { createLogoStore } from './logos.mjs';
import { createShrinker } from './shrink.mjs';
import { createWebAuthnStore, resolveWebAuthnOrigin } from './webauthn.mjs';
import { createServiceRegistry } from './services/registry.mjs';
import { createTerminals } from './terminals.mjs';
import { createCloud } from './cloud/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIG_PATH = process.env.FLEET_CONFIG || path.join(ROOT_DIR, 'config.json');
const PREFS_PATH = process.env.FLEET_PREFS || path.join(ROOT_DIR, 'prefs.json');
const DROP_DIR = process.env.FLEET_DROP_DIR || path.join(ROOT_DIR, 'data', 'drop');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  return JSON.parse(raw);
}

const config = loadConfig();
const prefsStore = createPrefsStore(PREFS_PATH, config.machines.map((m) => m.id));
const dropStore = createDropStore({
  dataDir: DROP_DIR,
  targets: buildDropTargets(config),
  defaultTtlMs: config.drop?.defaultTtlMs,
  secretTtlMs: Number(process.env.FLEET_SECRET_TTL_MS) || config.drop?.secretTtlMs,
  maxPendingSecrets: Number(process.env.FLEET_MAX_PENDING_SECRETS) || config.drop?.maxPendingSecrets,
  maxFileBytes: config.drop?.maxFileBytes,
  maxTotalBytes: config.drop?.maxTotalBytes,
});
const pushStore = createPushStore({
  dataDir: DROP_DIR,
  subject: config.push?.subject,
  allowInsecureLocalEndpoints: process.env.FLEET_ALLOW_LOCAL_PUSH === '1',
});
const accountStore = createAccountStore({ dataDir: DROP_DIR });
const logoStore = createLogoStore({ dataDir: DROP_DIR });
const cloud = createCloud({ config: config.cloud, dataDir: DROP_DIR, notify: (message) => pushStore.notifyAll(message) });
const shrinker = createShrinker({
  dataDir: DROP_DIR,
  dropStore,
  deviceName: dropDeviceName,
  maxFileBytes: config.drop?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes: config.drop?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
  notify: (item, message) => void pushStore.notifyDropItem(item, {
    message,
    getBadgeCount: (deviceId) => dropStore.list({ viewerDeviceId: deviceId }).stats.count,
  }),
});
const webAuthnStore = createWebAuthnStore({
  dataDir: DROP_DIR,
  challengeTtlMs: Number(process.env.FLEET_WEBAUTHN_CHALLENGE_TTL_MS) || undefined,
  rpName: config.hubName || 'Fleet',
});
const terminals = createTerminals({ rexPath: process.env.FLEET_REX || config.rexPath });
const PORT = Number(process.env.FLEET_PORT || config.port || 8788);
const LOCAL_ONLY = process.argv.includes('--local');

// The last 60 minutes, sampled about every 10 s
const HISTORY_WINDOW_MS = 60 * 60_000;
const HISTORY_INTERVAL_MS = 10_000;
const history = []; // { ts, totalW, machines: { [id]: { w, cpu, gpu } } }
let lastHistoryAt = 0;

let fleetCache = { at: 0, data: null };
let inFlightFleet = null;
const CACHE_TTL_MS = 2000;
const activeModeTarget = new Map();       // machineId -> 'RemoteLow' | 'RemoteHigh' | 'Normal'
const activeRestart = new Map();          // machineId -> { startedAt, sawOffline }
const activeWake = new Map();             // machineId -> when a plain wake was sent; cleared once it answers
const WAKE_TIMEOUT_MS = 150_000;          // same as the clients' wake timeout
const autoShutdownRules = new Map();      // machineId -> rule
const WAKE_POLL_MS = Number(process.env.FLEET_WAKE_POLL_MS || 2500);
const WAKE_START_TIMEOUT_MS = Number(process.env.FLEET_WAKE_START_TIMEOUT_MS || 180_000);
const RESTART_TIMEOUT_MS = 120_000;

const serviceRegistry = createServiceRegistry({
  config,
  fetchJson,
  sendWakeOnLan,
  invalidateCache: () => { fleetCache.at = 0; },
  wakePollMs: WAKE_POLL_MS,
  wakeTimeoutMs: WAKE_START_TIMEOUT_MS,
  run,
  isTcpPortOpen,
});

function run(cmd, args = [], timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || '') });
    });
  });
}

function isTcpPortOpen(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    if (!host) return resolve(false);
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function extractHost(urlStr) {
  try {
    return new URL(urlStr).hostname || null;
  } catch {
    return null;
  }
}

async function getTailscaleIp() {
  for (const bin of ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', 'tailscale']) {
    const res = await run(bin, ['ip', '-4'], 3000);
    if (res.ok) {
      const ip = res.stdout.trim().split(/\r?\n/)[0];
      if (/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return ip;
    }
  }
  return null;
}

const TAILSCALE_PEERS_TTL_MS = 60_000;
let tailscalePeersCache = { at: 0, peers: { byIp: new Map(), list: [] } };
let inFlightTailscalePeers = null;

async function getTailscalePeers() {
  const statusFile = process.env.FLEET_TAILSCALE_STATUS_FILE;
  if (statusFile) {
    try {
      return parseTailscaleStatus(fs.readFileSync(statusFile, 'utf8'));
    } catch {
      return { byIp: new Map(), list: [] };
    }
  }
  const now = Date.now();
  if (now - tailscalePeersCache.at < TAILSCALE_PEERS_TTL_MS) {
    return tailscalePeersCache.peers;
  }
  if (!inFlightTailscalePeers) {
    const req = (async () => {
      for (const bin of ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', 'tailscale']) {
        const res = await run(bin, ['status', '--json'], 2500);
        if (res.ok && res.stdout.trim()) {
          const peers = parseTailscaleStatus(res.stdout);
          tailscalePeersCache = { at: Date.now(), peers };
          return peers;
        }
      }
      const empty = { byIp: new Map(), list: [] };
      tailscalePeersCache = { at: Date.now(), peers: empty };
      return empty;
    })();
    inFlightTailscalePeers = req;
    req.finally(() => {
      if (inFlightTailscalePeers === req) inFlightTailscalePeers = null;
    });
  }
  return inFlightTailscalePeers;
}

async function resolveDropClient(req, { forcePeerLookup = false } = {}) {
  const remoteAddress = req.socket?.remoteAddress || '';
  const forwardedFor = req.headers['x-forwarded-for'] || '';
  const localMacId = config.machines.find((m) => m.type === 'local-mac')?.id || null;
  const targets = dropStore.getTargets();

  const quick = detectClientDevice({ remoteAddress, forwardedFor, targets, localMacId });
  const clientIp = quick.detectedClient?.ip || null;
  const shouldLookupPeers = Boolean(
    (forcePeerLookup && clientIp && isTailscaleIp(clientIp))
    || (!quick.detectedDeviceId && clientIp && isTailscaleIp(clientIp))
  );
  if (!shouldLookupPeers) {
    return { ...quick, tailscalePeers: null };
  }
  const tailscalePeers = await getTailscalePeers();
  const resolved = detectClientDevice({ remoteAddress, forwardedFor, targets, localMacId, tailscalePeers });
  return { ...resolved, tailscalePeers };
}

function dropDeviceName(deviceId) {
  const found = dropStore.getTargets().find((t) => t.id === deviceId);
  return found ? found.name : 'Device';
}

function localMacDeviceId() {
  return config.machines.find((m) => m.type === 'local-mac')?.id || null;
}

async function getHubDnsName() {
  const peers = await getTailscalePeers();
  return peers.list.find((p) => p.isSelf)?.dnsName || null;
}

/** `renamed`: the device enrolled under the Hub's old hostname and has to set up biometrics again. */
function webAuthnStatusForDevice(deviceId, req, hubDnsName) {
  if (!deviceId) return { enrolled: false, eligible: false, renamed: false };
  const renamed = webAuthnStore.isStrandedByRename(deviceId, resolveWebAuthnOrigin(req)?.rpId, hubDnsName);
  return {
    enrolled: webAuthnStore.isDeviceEnrolled(deviceId) && !renamed,
    eligible: deviceId !== localMacDeviceId(),
    renamed,
  };
}

async function fetchJson(url, { method = 'GET', body, timeoutMs = 4500 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['X-Fleet-Action'] = '1';
    }
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, data: json };
  } catch (err) {
    return { ok: false, status: 0, error: err?.name === 'AbortError' ? 'Timed out' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeWinAgent(machineCfg, raw) {
  // Supports both upgraded agent-win (RemoteLow/RemoteHigh/Normal + lumex host fields) and legacy pc-dashboard
  let mode = raw.mode || 'Mixed';
  if (mode === 'Remote') mode = 'RemoteLow';

  const lumexRaw = raw.lumex || {};
  const hasRichLumex = typeof lumexRaw.browserReady === 'boolean';
  const lumex = hasRichLumex
    ? lumexRaw
    : {
        appRunning: Boolean(raw.sys?.services?.Lumex),
        caddyRunning: Boolean(raw.sys?.services?.caddy),
        gatewayRunning: null,
        browserListening: null,
        browserReady: Boolean(raw.sys?.services?.Lumex && raw.sys?.services?.caddy),
        publicUrl: machineCfg.lumexUrl || null,
        lastStream: lumexRaw.at ? lumexRaw : null,
      };

  // Agents before v3 only report their busiest processes, so `processes` stays null for them.
  const { processes, topProcs, ...sys } = raw.sys || {};

  return {
    id: machineCfg.id,
    kind: 'windows',
    name: machineCfg.name || raw.hostname || 'Windows PC',
    role: machineCfg.role || 'Lumex Host & GPU',
    online: true,
    ts: raw.ts || new Date().toISOString(),
    hostname: raw.hostname || machineCfg.name,
    macAddress: machineCfg.macAddress || null,
    lumexUrl: lumex.publicUrl || machineCfg.lumexUrl || null,
    mode,
    modeBusy: Boolean(raw.modeBusy || activeModeTarget.has(machineCfg.id)),
    modeTarget: activeModeTarget.get(machineCfg.id) || raw.modeTarget || null,
    lumexBusy: Boolean(raw.lumexBusy || serviceRegistry.getLumexTransitionForMachine(machineCfg.id)),
    lumexTransition: serviceRegistry.getLumexTransitionForMachine(machineCfg.id) || raw.lumexTransition || null,
    est: raw.est || null,
    estWallW: raw.est?.totalWallW ?? 0,
    gpu: raw.gpu || null,
    sys: raw.sys ? sys : null,
    processes: processes?.length ? aggregateProcesses(processes) : null,
    topProcs: aggregateProcesses(topProcs),
    lumex,
    agentVersion: raw.agentVersion || 1,
  };
}

function isWaking(machineId) {
  const since = activeWake.get(machineId);
  if (since === undefined) return false;
  if (Date.now() - since < WAKE_TIMEOUT_MS) return true;
  activeWake.delete(machineId);
  return false;
}

async function pollWindowsMachine(machineCfg, forceFresh = false) {
  const baseUrl = machineCfg.agentUrl.replace(/\/+$/, '');
  const host = extractHost(baseUrl);
  const statusUrl = forceFresh ? `${baseUrl}/api/status?fresh=1` : `${baseUrl}/api/status`;
  const [res, sshOpen] = await Promise.all([
    fetchJson(statusUrl, { timeoutMs: forceFresh ? 10_000 : 3500 }),
    isTcpPortOpen(host, 22, 600),
  ]);
  if (!res.ok || !res.data) {
    return {
      id: machineCfg.id,
      kind: 'windows',
      name: machineCfg.name || 'Windows PC',
      role: machineCfg.role || 'Lumex Host & GPU',
      online: false,
      sshReachable: sshOpen,
      ts: new Date().toISOString(),
      macAddress: machineCfg.macAddress || null,
      lumexUrl: machineCfg.lumexUrl || null,
      mode: 'Offline',
      waking: isWaking(machineCfg.id),
      wakeStartPhase: serviceRegistry.getWakePhaseForMachine(machineCfg.id),
      restarting: activeRestart.has(machineCfg.id),
      estWallW: 2,
      error: res.error || `HTTP ${res.status}`,
      lumex: {
        appRunning: false,
        caddyRunning: false,
        gatewayRunning: false,
        browserListening: false,
        browserReady: false,
        publicUrl: machineCfg.lumexUrl || null,
        lastStream: null,
      },
    };
  }
  activeWake.delete(machineCfg.id);
  const normalized = normalizeWinAgent(machineCfg, res.data);
  normalized.sshReachable = sshOpen;
  normalized.wakeStartPhase = serviceRegistry.getWakePhaseForMachine(machineCfg.id);
  normalized.restarting = activeRestart.has(machineCfg.id);
  return normalized;
}

async function pollRemoteMac(machineCfg) {
  const baseUrl = machineCfg.agentUrl.replace(/\/+$/, '');
  const host = extractHost(baseUrl);
  const [res, sshOpen] = await Promise.all([
    fetchJson(`${baseUrl}/api/local-mac`, { timeoutMs: 3000 }),
    isTcpPortOpen(host, 22, 600),
  ]);
  if (!res.ok || !res.data) {
    return {
      id: machineCfg.id,
      kind: 'mac',
      name: machineCfg.name || 'Mac',
      role: machineCfg.role || 'Portable Mac',
      online: false,
      sshReachable: sshOpen,
      ts: new Date().toISOString(),
      estWallW: 0,
      error: res.error || `HTTP ${res.status}`,
    };
  }
  return {
    ...res.data,
    id: machineCfg.id,
    name: machineCfg.name || res.data.name,
    role: machineCfg.role || res.data.role,
    sshReachable: sshOpen,
  };
}

async function collectFleet(forceFresh = false) {
  const results = await Promise.all(
    config.machines.map(async (m) => {
      if (m.type === 'local-mac') {
        const [status, sshOpen] = await Promise.all([collectMacStatus(m), isTcpPortOpen('127.0.0.1', 22, 400)]);
        return { ...status, sshReachable: sshOpen || Boolean(status.services?.SSH) };
      }
      if (m.type === 'remote-win') return pollWindowsMachine(m, forceFresh);
      if (m.type === 'remote-mac') return pollRemoteMac(m);
      return { id: m.id, name: m.name, online: false, sshReachable: false, error: `Unknown machine type: ${m.type}` };
    })
  );

  const [localServices] = await Promise.all([
    serviceRegistry.collectServices(results),
    ...results.map(async (m, i) => {
      m.terminal = await terminals.view(config.machines[i], { online: m.online, fresh: forceFresh });
    }),
  ]);
  // Sorted by host: machines in config order, then each cloud provider.
  const hostOrder = (svc) => config.machines.findIndex((m) => m.id === svc.machineId);
  const fleetServices = [...localServices.sort((a, b) => hostOrder(a) - hostOrder(b)), ...cloud.services()];
  const onlineCount = results.filter((m) => m.online).length;
  const totalWallW = results.reduce((sum, m) => sum + (Number.isFinite(m.estWallW) ? m.estWallW : 0), 0);
  const now = Date.now();

  // Settle restart tracking and evaluate PC auto-shutdown rules.
  for (const m of results) {
    if (m.kind !== 'windows') continue;

    const rs = activeRestart.get(m.id);
    if (rs) {
      if (!m.online) rs.sawOffline = true;
      if ((rs.sawOffline && m.online) || now - rs.startedAt > RESTART_TIMEOUT_MS) {
        activeRestart.delete(m.id);
        m.restarting = false;
      } else {
        m.restarting = true;
      }
    }

    const rule = autoShutdownRules.get(m.id);
    const { nextRule, view, shouldShutdown } = evaluateAutoShutdown(rule, m, now, fleetServices);
    if (nextRule.mode === 'off') autoShutdownRules.delete(m.id);
    else autoShutdownRules.set(m.id, nextRule);
    m.autoShutdown = view;

    if (shouldShutdown) {
      const cfg = findMachine(m.id);
      if (cfg?.agentUrl) {
        const baseUrl = cfg.agentUrl.replace(/\/+$/, '');
        console.log(`[fleet-dashboard] Auto-shutdown (${rule.mode}) triggered for ${m.id}`);
        void fetchJson(`${baseUrl}/api/power`, { method: 'POST', body: { action: 'shutdown' }, timeoutMs: 8000 });
      }
    }
  }

  if (now - lastHistoryAt >= HISTORY_INTERVAL_MS - 1000 || history.length === 0) {
    lastHistoryAt = now;
    const perMachine = {};
    for (const m of results) {
      perMachine[m.id] = {
        w: m.estWallW || 0,
        cpu: m.kind === 'mac' ? (m.cpuPct ?? 0) : (m.sys?.cpuPct ?? 0),
        gpu: m.gpu?.utilPct ?? 0,
        online: m.online,
      };
    }
    history.push({ ts: now, totalW: Math.round(totalWallW), machines: perMachine });
    while (now - history[0].ts > HISTORY_WINDOW_MS) history.shift();
  }

  return {
    ts: new Date(now).toISOString(),
    hubName: config.hubName || 'Fleet',
    summary: {
      onlineCount,
      totalCount: results.length,
      totalWallW: Math.round(totalWallW),
    },
    fleetServices,
    machines: results,
    history,
  };
}

async function getFleetCached(force = false, freshAgent = false) {
  const now = Date.now();
  if (!force && !freshAgent && fleetCache.data && now - fleetCache.at < CACHE_TTL_MS) {
    return fleetCache.data;
  }
  if (freshAgent || !inFlightFleet) {
    const req = collectFleet(freshAgent)
      .then((data) => {
        fleetCache = { at: Date.now(), data };
        return data;
      });
    inFlightFleet = req;
    req.finally(() => {
      if (inFlightFleet === req) inFlightFleet = null;
    });
    return req;
  }
  return inFlightFleet;
}

/** What clients see: pins resolved to live state. The full process list has its own endpoint. */
function fleetView(data) {
  const prefs = prefsStore.get();
  return {
    ...data,
    prefs,
    machines: data.machines.map(({ processes = null, topProcs = [], runningApps, ...machine }) => {
      const pins = prefs.pinnedProcesses[machine.id] || [];
      return {
        ...machine,
        // Left out for machines this Hub can't open apps on.
        apps: supportsApps(findMachine(machine.id))
          ? resolveApps(prefs.apps[machine.id], { online: machine.online, processes, runningApps })
          : undefined,
        pinnedProcs: resolvePinned(pins, processes, topProcs),
        topProcs: topUnpinned(processes || topProcs, pins),
      };
    }),
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function verifyMutationRequest(req) {
  if (req.headers['x-fleet-action'] !== '1') {
    return 'Missing X-Fleet-Action header.';
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      const allowedHosts = new Set([host]);
      const remoteAddr = req.socket?.remoteAddress || '';
      const isLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      const fwdHost = req.headers['x-forwarded-host'];
      if (isLoopback && typeof fwdHost === 'string' && fwdHost.trim()) {
        allowedHosts.add(fwdHost.split(',')[0].trim());
      }
      if (!allowedHosts.has(parsed.host)) return 'Cross-origin request rejected.';
    } catch {
      return 'Invalid Origin header.';
    }
  }
  return null;
}

function serveStatic(res, relPath, extraHeaders = {}) {
  const safeName = path.basename(relPath);
  const full = path.join(PUBLIC_DIR, safeName);
  fs.readFile(full, (err, buf) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(safeName);
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || safeName === 'sw.js' ? 'no-cache' : 'public, max-age=3600',
      ...extraHeaders,
    });
    res.end(buf);
  });
}

function findMachine(id) {
  return config.machines.find((m) => m.id === id) || null;
}

const supportsApps = (machine) => machine?.type === 'local-mac' || machine?.type === 'remote-win';

/** Every app installed on the machine, as [{ id, name, process }]. */
async function listInstalledApps(machine) {
  if (machine.type === 'local-mac') return listMacApps();
  const res = await fetchJson(`${machine.agentUrl.replace(/\/+$/, '')}/api/apps`, { timeoutMs: 18_000 });
  if (res.ok && Array.isArray(res.data?.apps)) return res.data.apps;
  if (res.status === 404) throw new Error(`Update the agent on ${machine.name || 'this PC'} to use app shortcuts.`);
  throw new Error(res.data?.error || `${machine.name || 'This PC'} didn't answer.`);
}

async function handleAppAction(machine, action, body) {
  const appId = String(body?.app || '');
  if (action === 'app-add') {
    const app = (await listInstalledApps(machine)).find((a) => a.id === appId);
    if (!app) return { status: 404, data: { error: 'That app is not installed.' } };
    prefsStore.addApp(machine.id, app);
    return { status: 200, data: { ok: true } };
  }
  const saved = (prefsStore.get().apps[machine.id] || []).find((a) => a.id === appId);
  if (!saved) return { status: 404, data: { error: 'That app is not on this machine\'s list.' } };
  if (action === 'app-remove') {
    prefsStore.removeApp(machine.id, appId);
    return { status: 200, data: { ok: true } };
  }
  const open = action === 'app-open';
  if (machine.type === 'local-mac') {
    const result = await (open ? openMacApp(saved) : closeMacApp(saved));
    fleetCache.at = 0;
    return { status: 200, data: { ok: true, ...result } };
  }
  const res = await fetchJson(`${machine.agentUrl.replace(/\/+$/, '')}/api/apps`, {
    method: 'POST', body: { action: open ? 'open' : 'close', id: appId }, timeoutMs: 45_000,
  });
  fleetCache.at = 0;
  if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || `${saved.name} didn't respond.` } };
  return { status: 200, data: res.data };
}

const APP_ACTIONS = new Set(['app-add', 'app-remove', 'app-open', 'app-close']);

async function handleAction(machineId, body) {
  const machine = findMachine(machineId);
  if (!machine) return { status: 404, data: { error: `Unknown machine: ${machineId}` } };

  const action = String(body?.action || '');

  if (APP_ACTIONS.has(action) && supportsApps(machine)) return handleAppAction(machine, action, body);

  if (action === 'terminal-open') {
    try {
      const url = await terminals.open(machine);
      fleetCache.at = 0;
      return { status: 200, data: { ok: true, url } };
    } catch (err) {
      return { status: 502, data: { error: err.message } };
    }
  }

  // Service actions (generic "service:<id>:<op>" and legacy "lumex-*")
  const parsedSvc = serviceRegistry.parseServiceAction(machineId, action);
  if (parsedSvc) {
    return serviceRegistry.executeServiceAction(parsedSvc.spec, parsedSvc.op, body);
  }

  // Local Mac actions
  if (machine.type === 'local-mac') {
    if (action === 'keep-awake') {
      const res = setKeepAwake(Boolean(body?.enabled));
      fleetCache.at = 0;
      return { status: 200, data: { ok: true, ...res } };
    }
    return { status: 400, data: { error: `Unsupported Mac action: ${action}` } };
  }

  // Windows PC actions
  if (machine.type === 'remote-win') {
    if (action === 'wol') {
      if (!machine.macAddress) {
        return { status: 400, data: { error: 'No MAC address configured for this machine.' } };
      }
      const wolRes = await sendWakeOnLan(machine.macAddress);
      activeWake.set(machine.id, Date.now());
      fleetCache.at = 0;
      return { status: 200, data: { ok: true, message: `WOL magic packet sent to ${wolRes.mac}`, ...wolRes } };
    }

    const baseUrl = machine.agentUrl.replace(/\/+$/, '');

    if (action === 'auto-shutdown') {
      let rule;
      try {
        rule = validateAutoShutdownInput(body);
      } catch (err) {
        return { status: 400, data: { error: err.message } };
      }
      if (rule.mode === 'off') autoShutdownRules.delete(machine.id);
      else autoShutdownRules.set(machine.id, rule);
      fleetCache.at = 0;
      const msg = rule.mode === 'off'
        ? 'Auto-shutdown off.'
        : rule.mode === 'countdown'
          ? `Shutting down in ${rule.minutes}m.`
          : `Auto-shutdown after ${rule.minutes}m idle.`;
      return { status: 200, data: { ok: true, autoShutdown: rule, message: msg } };
    }

    if (action === 'mode') {
      const mode = String(body?.mode || '');
      if (!['RemoteLow', 'RemoteHigh', 'Normal'].includes(mode)) {
        return { status: 400, data: { error: 'Mode must be RemoteLow, RemoteHigh, or Normal.' } };
      }
      activeModeTarget.set(machine.id, mode);
      try {
        const res = await fetchJson(`${baseUrl}/api/mode`, { method: 'POST', body: { mode }, timeoutMs: 36_000 });
        fleetCache.at = 0;
        if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || 'Mode change failed.' } };
        return { status: 200, data: res.data };
      } finally {
        activeModeTarget.delete(machine.id);
      }
    }

    if (action === 'shutdown' || action === 'restart') {
      serviceRegistry.cancelWakeJobsForMachine(machine.id);
      activeWake.delete(machine.id);
      autoShutdownRules.delete(machine.id);
      const res = await fetchJson(`${baseUrl}/api/power`, { method: 'POST', body: { action }, timeoutMs: 8000 });
      if (res.ok && action === 'restart') {
        activeRestart.set(machine.id, { startedAt: Date.now(), sawOffline: false });
      }
      fleetCache.at = 0;
      if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || `${action} failed.` } };
      return { status: 200, data: res.data };
    }

    return { status: 400, data: { error: `Unsupported PC action: ${action}` } };
  }

  return { status: 400, data: { error: `No actions supported for ${machine.type}` } };
}

function createServer() {
  return http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/') return serveStatic(res, 'index.html');
    if (req.method === 'GET' && urlPath === '/sw.js') return serveStatic(res, 'sw.js', { 'Service-Worker-Allowed': '/' });
    if (req.method === 'GET' && urlPath === '/manifest.json') return serveStatic(res, 'manifest.json');
    if (req.method === 'GET' && urlPath === '/icon.svg') return serveStatic(res, 'icon.svg');
    if (req.method === 'GET' && urlPath === '/apple-touch-icon.png') return serveStatic(res, 'apple-touch-icon.png');
    if (req.method === 'GET' && urlPath === '/lumex-icon.png') return serveStatic(res, 'lumex-icon.png');
    const iconMatch = urlPath.match(/^\/icons\/([a-z0-9][a-z0-9_-]{0,47}\.(?:png|svg))$/i);
    if (req.method === 'GET' && iconMatch) {
      const full = path.join(PUBLIC_DIR, 'icons', path.basename(iconMatch[1]));
      fs.readFile(full, (err, buf) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(full).toLowerCase();
        res.writeHead(200, {
          'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=3600',
        });
        res.end(buf);
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/health') {
      return sendJson(res, 200, { ok: true, ts: new Date().toISOString() });
    }

    if (req.method === 'GET' && urlPath === '/api/local-mac') {
      const localMac = config.machines.find((m) => m.type === 'local-mac');
      if (!localMac) return sendJson(res, 404, { error: 'No local Mac configured' });
      try {
        return sendJson(res, 200, await collectMacStatus(localMac));
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    if (req.method === 'GET' && urlPath === '/api/fleet') {
      try {
        const force = (req.url || '').includes('fresh=1');
        return sendJson(res, 200, fleetView(await getFleetCached(force, force)));
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    const processesMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/processes$/);
    if (req.method === 'GET' && processesMatch) {
      try {
        const machine = (await getFleetCached()).machines.find((m) => m.id === processesMatch[1]);
        if (!machine) return sendJson(res, 404, { error: `Unknown machine: ${processesMatch[1]}` });
        // complete: false means only the busiest processes are known (older agent or offline).
        return sendJson(res, 200, {
          complete: Array.isArray(machine.processes),
          processes: machine.processes || machine.topProcs || [],
        });
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    const appsMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/apps$/);
    if (req.method === 'GET' && appsMatch) {
      const machine = findMachine(appsMatch[1]);
      if (!supportsApps(machine)) return sendJson(res, 404, { error: 'No app shortcuts for this machine.' });
      try {
        const apps = await listInstalledApps(machine);
        return sendJson(res, 200, { apps: apps.map(({ id, name }) => ({ id, name })) });
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/prefs') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      let clean;
      try {
        const body = await readJsonBody(req);
        clean = validatePrefs(body, config.machines.map((m) => m.id));
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        return sendJson(res, 200, { ok: true, prefs: prefsStore.update(clean) });
      } catch (err) {
        return sendJson(res, 500, { error: `Could not save preferences: ${err.message}` });
      }
    }

    const logoMatch = urlPath.match(/^\/api\/accounts\/logo\/([a-f0-9]{16})$/);
    if (req.method === 'GET' && logoMatch) {
      const client = await resolveDropClient(req);
      const logo = client.detectedDeviceId ? logoStore.read(logoMatch[1]) : null;
      if (!logo) return sendJson(res, 404, { error: 'Logo not found.' });
      // An SVG opened on its own could run scripts, so it gets no permissions here.
      res.writeHead(200, {
        'Content-Type': logo.type,
        'Cache-Control': 'private, max-age=86400',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(logo.body);
    }

    // Costs and logins are personal, so Accounts is limited to the same devices as Drop.
    const accountsMatch = urlPath.match(/^\/api\/accounts(?:\/(import|acc_[a-f0-9]{16}))?$/);
    if (accountsMatch) {
      const target = accountsMatch[1];
      const isRead = req.method === 'GET' && !target;
      const isDelete = req.method === 'DELETE' && target && target !== 'import';
      if (!isRead && !isDelete && req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
      const guardErr = isRead ? null : verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) return sendJson(res, 403, { error: 'This device is not authorized for Accounts.' });
      if (isRead) {
        const view = accountStore.view();
        const accounts = view.accounts.map((a) => ({ ...a, logo: logoStore.keyFor(a) }));
        return sendJson(res, 200, { ...view, accounts, logosLoading: logoStore.isLoading(), reminderDevices: pushStore.listSubscriptions().length });
      }
      try {
        if (isDelete) {
          return accountStore.remove(target) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'Account not found.' });
        }
        const body = await readJsonBody(req, target === 'import' ? 512 * 1024 : 16_384);
        if (target === 'import') return sendJson(res, 200, { ok: true, ...accountStore.importAll(body?.accounts) });
        const account = target ? accountStore.update(target, body) : accountStore.add(body);
        return account ? sendJson(res, 200, { ok: true, id: account.id }) : sendJson(res, 404, { error: 'Account not found.' });
      } catch (err) {
        return sendJson(res, err.code ? 500 : 400, { error: err.message });
      }
    }

    const actionMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/action$/);
    if (req.method === 'POST' && actionMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        const result = await handleAction(actionMatch[1], body);
        return sendJson(res, result.status, result.data);
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    const svcActionMatch = urlPath.match(/^\/api\/services\/([a-zA-Z0-9_:-]+)\/action$/);
    if (req.method === 'POST' && svcActionMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const spec = serviceRegistry.findSpec(decodeURIComponent(svcActionMatch[1]));
      if (!spec) return sendJson(res, 404, { error: `Unknown service: ${svcActionMatch[1]}` });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const op = String(body?.action || '').trim();
      if (!op) return sendJson(res, 400, { error: 'Missing action.' });
      try {
        const result = await serviceRegistry.executeServiceAction(spec, op, body);
        return sendJson(res, result.status, result.data);
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    // ---- Drop API (Tailscale-scoped per device) ----
    if (req.method === 'GET' && urlPath === '/api/drop') {
      const { detectedDeviceId, detectedClient } = await resolveDropClient(req);
      const scoped = dropStore.list({ viewerDeviceId: detectedDeviceId });
      return sendJson(res, 200, {
        ...scoped,
        detectedDeviceId,
        detectedClient,
        webauthn: webAuthnStatusForDevice(detectedDeviceId, req, await getHubDnsName()),
        shrink: shrinker.view(detectedDeviceId),
      });
    }

    if (req.method === 'GET' && urlPath === '/api/drop/events') {
      const initialClient = await resolveDropClient(req, { forcePeerLookup: true });
      const remoteAddress = req.socket?.remoteAddress || '';
      const forwardedFor = req.headers['x-forwarded-for'] || '';
      const localMacId = localMacDeviceId();
      const hubDnsName = await getHubDnsName();
      const buildEventPayload = () => {
        const targets = dropStore.getTargets();
        const detected = detectClientDevice({
          remoteAddress,
          forwardedFor,
          targets,
          localMacId,
          tailscalePeers: initialClient.tailscalePeers,
        });
        const scoped = dropStore.list({ viewerDeviceId: detected.detectedDeviceId });
        return {
          ...scoped,
          detectedDeviceId: detected.detectedDeviceId,
          detectedClient: detected.detectedClient,
          webauthn: webAuthnStatusForDevice(detected.detectedDeviceId, req, hubDnsName),
          shrink: shrinker.view(detected.detectedDeviceId),
        };
      };
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: drop\ndata: ${JSON.stringify(buildEventPayload())}\n\n`);
      const unsub = dropStore.subscribe(() => {
        if (!res.writableEnded) {
          res.write(`event: drop\ndata: ${JSON.stringify(buildEventPayload())}\n\n`);
        }
      });
      const hb = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 25_000);
      hb.unref();
      req.on('close', () => {
        clearInterval(hb);
        unsub();
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/drop/peers') {
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      const tsPeers = await getTailscalePeers();
      const registered = dropStore.getTargets().filter((t) => t.id !== 'all');
      const registeredIps = new Set(registered.map((d) => normalizeIp(d.tailscaleIp)).filter(Boolean));
      const registeredDns = new Set(registered.map((d) => String(d.dnsName || '').toLowerCase()).filter(Boolean));
      const unregistered = (tsPeers.list || [])
        .filter((p) => !p.isSelf && p.tailscaleIp)
        .filter((p) => !(p.ips || []).some((ip) => registeredIps.has(ip)) && !(p.dnsName && registeredDns.has(p.dnsName)))
        .map((p) => ({
          name: p.suggestedName,
          kind: p.kind,
          tailscaleIp: p.tailscaleIp,
          dnsName: p.dnsName,
          online: p.online,
        }));
      return sendJson(res, 200, { peers: unregistered });
    }

    if (req.method === 'POST' && urlPath === '/api/drop/devices') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req, { forcePeerLookup: true });
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'Only an authorized device can manage Drop devices.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        let tailscaleIp = body?.tailscaleIp;
        let dnsName = body?.dnsName;
        if (body?.claimThisDevice) {
          if (!tailscaleIp && client.detectedClient?.ip && isTailscaleIp(client.detectedClient.ip)) {
            tailscaleIp = client.detectedClient.ip;
          }
          if (!dnsName && client.detectedClient?.dnsName) {
            dnsName = client.detectedClient.dnsName;
          }
        }
        const device = dropStore.upsertDevice({
          id: body?.id,
          name: body?.name,
          kind: body?.kind,
          tailscaleIp,
          dnsName,
        });
        return sendJson(res, 200, { ok: true, device, targets: dropStore.getTargets() });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    const dropDeviceDeleteMatch = urlPath.match(/^\/api\/drop\/devices\/([a-z0-9][a-z0-9_-]{0,47})$/i);
    if (req.method === 'DELETE' && dropDeviceDeleteMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'Only an authorized device can manage Drop devices.' });
      }
      const targetId = dropDeviceDeleteMatch[1].trim().toLowerCase();
      const removed = dropStore.removeDevice(targetId);
      if (!removed) return sendJson(res, 404, { error: 'Custom device not found.' });
      webAuthnStore.removeDeviceCredentials(targetId);
      return sendJson(res, 200, { ok: true, targets: dropStore.getTargets() });
    }

    // Clients send secrets to /secret: a Hub too old to know it answers 404 instead of storing the text as a normal item.
    const isSecretPost = urlPath === '/api/drop/secret';
    if (req.method === 'POST' && (urlPath === '/api/drop/text' || isSecretPost)) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      let body;
      try {
        body = await readJsonBody(req, 300_000);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        const item = dropStore.addText({
          text: body?.text,
          target: body?.target,
          from: dropDeviceName(client.detectedDeviceId),
          fromDeviceId: client.detectedDeviceId,
          secret: isSecretPost || body?.secret === true,
        });
        void pushStore.notifyDropItem(item, {
          getBadgeCount: (deviceId) => dropStore.list({ viewerDeviceId: deviceId }).stats.count,
        });
        return sendJson(res, 201, { ok: true, item });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/drop/file') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        req.resume();
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      try {
        const item = await dropStore.addFileStream(req, {
          fileName: req.headers['x-drop-name'],
          mimeType: req.headers['content-type'],
          target: req.headers['x-drop-target'],
          from: dropDeviceName(client.detectedDeviceId),
          fromDeviceId: client.detectedDeviceId,
        });
        void pushStore.notifyDropItem(item, {
          getBadgeCount: (deviceId) => dropStore.list({ viewerDeviceId: deviceId }).stats.count,
        });
        return sendJson(res, 201, { ok: true, item });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    // ---- Web Push API (Tailscale-scoped per device) ----
    if (req.method === 'POST' && urlPath === '/api/drop/shrink') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        req.resume();
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      try {
        const job = await shrinker.add(req, {
          fileName: sanitizeFileName(req.headers['x-drop-name']),
          mimeType: req.headers['content-type'],
          target: req.headers['x-drop-target'],
          preset: req.headers['x-shrink-preset'],
          fitMb: req.headers['x-shrink-mb'],
          keepLocation: req.headers['x-shrink-keep-location'] === '1',
          batch: req.headers['x-shrink-batch'],
          batchSize: req.headers['x-shrink-batch-size'],
          owner: client.detectedDeviceId,
        });
        return sendJson(res, 202, { ok: true, job });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    const shrinkJobMatch = urlPath.match(/^\/api\/drop\/shrink\/(shr_[0-9]+_[a-f0-9]+)$/);
    if (req.method === 'DELETE' && shrinkJobMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId || !shrinker.remove(shrinkJobMatch[1], client.detectedDeviceId)) {
        return sendJson(res, 404, { error: 'Shrink job not found.' });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && urlPath === '/api/push/config') {
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      return sendJson(res, 200, {
        ok: true,
        vapidPublicKey: pushStore.getPublicKey(),
        deviceId: client.detectedDeviceId,
        subscribedCount: pushStore.listSubscriptions(client.detectedDeviceId).length,
      });
    }

    if (req.method === 'POST' && urlPath === '/api/push/subscribe') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      let body;
      try {
        body = await readJsonBody(req, 16_384);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        const subscribedCount = pushStore.subscribe(client.detectedDeviceId, body?.subscription || body);
        return sendJson(res, 200, { ok: true, subscribedCount });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/push/unsubscribe') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      let body;
      try {
        body = await readJsonBody(req, 8192);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        const subscribedCount = pushStore.unsubscribe(client.detectedDeviceId, body?.endpoint);
        return sendJson(res, 200, { ok: true, subscribedCount });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/push/test') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      let body = {};
      try {
        body = await readJsonBody(req, 8192);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const result = await pushStore.sendTest(client.detectedDeviceId, body?.endpoint || null);
      if (result.attempted === 0) {
        return sendJson(res, 404, { error: 'No push subscription registered for this device.' });
      }
      return sendJson(res, 200, { ok: result.sent > 0, ...result });
    }

    // ---- Drop WebAuthn biometric unlock API ----
    if (req.method === 'GET' && urlPath === '/api/drop/webauthn/status') {
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      return sendJson(res, 200, {
        ok: true,
        deviceId: client.detectedDeviceId,
        ...webAuthnStatusForDevice(client.detectedDeviceId, req, await getHubDnsName()),
      });
    }

    if (req.method === 'POST' && urlPath === '/api/drop/webauthn/register/options') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      if (client.detectedDeviceId === localMacDeviceId()) {
        return sendJson(res, 400, { error: 'Browser biometric enrollment is not used for the Hub Mac; use Touch ID in Fleet.app.' });
      }
      const originInfo = resolveWebAuthnOrigin(req);
      if (!originInfo) {
        return sendJson(res, 400, { error: 'Biometric unlock requires HTTPS on a Tailscale DNS hostname.' });
      }
      try {
        const options = webAuthnStore.createRegistrationOptions({
          deviceId: client.detectedDeviceId,
          deviceName: dropDeviceName(client.detectedDeviceId),
          origin: originInfo.origin,
          rpId: originInfo.rpId,
          hubRpId: await getHubDnsName(),
        });
        return sendJson(res, 200, { ok: true, options });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/drop/webauthn/register/verify') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      if (client.detectedDeviceId === localMacDeviceId()) {
        return sendJson(res, 400, { error: 'Browser biometric enrollment is not used for the Hub Mac; use Touch ID in Fleet.app.' });
      }
      const originInfo = resolveWebAuthnOrigin(req);
      if (!originInfo) {
        return sendJson(res, 400, { error: 'Biometric unlock requires HTTPS on a Tailscale DNS hostname.' });
      }
      let body;
      try {
        body = await readJsonBody(req, 16_384);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        const credential = webAuthnStore.verifyRegistration({
          deviceId: client.detectedDeviceId,
          origin: originInfo.origin,
          rpId: originInfo.rpId,
          hubRpId: await getHubDnsName(),
          credential: body?.credential || body,
        });
        dropStore.emitChange('devices');
        return sendJson(res, 200, { ok: true, enrolled: true, credential });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/drop/webauthn/unenroll/options') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      if (!webAuthnStore.isDeviceEnrolled(client.detectedDeviceId)) {
        return sendJson(res, 400, { error: 'Biometric unlock is not enabled for this device.' });
      }
      const originInfo = resolveWebAuthnOrigin(req);
      if (!originInfo) {
        return sendJson(res, 400, { error: 'Biometric unlock requires HTTPS on a Tailscale DNS hostname.' });
      }
      try {
        const options = webAuthnStore.createAssertionOptions({
          deviceId: client.detectedDeviceId,
          purpose: 'unenroll',
          secretId: null,
          origin: originInfo.origin,
          rpId: originInfo.rpId,
        });
        return sendJson(res, 200, { ok: true, options });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/drop/webauthn/unenroll/verify') {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      if (!webAuthnStore.isDeviceEnrolled(client.detectedDeviceId)) {
        return sendJson(res, 400, { error: 'Biometric unlock is not enabled for this device.' });
      }
      const originInfo = resolveWebAuthnOrigin(req);
      if (!originInfo) {
        return sendJson(res, 400, { error: 'Biometric unlock requires HTTPS on a Tailscale DNS hostname.' });
      }
      let body;
      try {
        body = await readJsonBody(req, 16_384);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        webAuthnStore.verifyAssertion({
          deviceId: client.detectedDeviceId,
          purpose: 'unenroll',
          secretId: null,
          origin: originInfo.origin,
          rpId: originInfo.rpId,
          assertion: body?.assertion,
        });
        webAuthnStore.removeDeviceCredentials(client.detectedDeviceId);
        dropStore.emitChange('devices');
        return sendJson(res, 200, { ok: true, enrolled: false });
      } catch (err) {
        return sendJson(res, err.status || 403, { error: err.message });
      }
    }

    const dropChallengeMatch = urlPath.match(/^\/api\/drop\/(drp_[0-9]+_[a-f0-9]+)\/challenge$/);
    if (req.method === 'POST' && dropChallengeMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      const secretId = dropChallengeMatch[1];
      if (!dropStore.canRevealSecret(secretId, client.detectedDeviceId)) {
        return sendJson(res, 404, { error: 'Secret not found.' });
      }
      if (!webAuthnStore.isDeviceEnrolled(client.detectedDeviceId)) {
        return sendJson(res, 400, { error: 'Biometric unlock is not enabled for this device.' });
      }
      const originInfo = resolveWebAuthnOrigin(req);
      if (!originInfo) {
        return sendJson(res, 400, { error: 'Biometric unlock requires HTTPS on a Tailscale DNS hostname.' });
      }
      try {
        const options = webAuthnStore.createAssertionOptions({
          deviceId: client.detectedDeviceId,
          purpose: 'reveal',
          secretId,
          origin: originInfo.origin,
          rpId: originInfo.rpId,
        });
        return sendJson(res, 200, { ok: true, options });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    const dropRevealMatch = urlPath.match(/^\/api\/drop\/(drp_[0-9]+_[a-f0-9]+)\/reveal$/);
    if (req.method === 'POST' && dropRevealMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      const secretId = dropRevealMatch[1];
      if (!dropStore.canRevealSecret(secretId, client.detectedDeviceId)) {
        return sendJson(res, 404, { error: 'Secret not found.' });
      }
      let body = {};
      try {
        body = await readJsonBody(req, 16_384);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      if (webAuthnStore.isDeviceEnrolled(client.detectedDeviceId)) {
        const originInfo = resolveWebAuthnOrigin(req);
        if (!originInfo || !body?.assertion) {
          return sendJson(res, 403, {
            error: 'This device uses browser biometrics. Open Drop in your HTTPS browser to reveal this secret.',
            code: 'WEBAUTHN_REQUIRED',
          });
        }
        try {
          webAuthnStore.verifyAssertion({
            deviceId: client.detectedDeviceId,
            purpose: 'reveal',
            secretId,
            origin: originInfo.origin,
            rpId: originInfo.rpId,
            assertion: body.assertion,
          });
        } catch (err) {
          return sendJson(res, err.status || 403, { error: err.message, ...(err.code ? { code: err.code } : {}) });
        }
      }
      const revealed = dropStore.revealSecret(secretId, client.detectedDeviceId);
      if (!revealed) {
        return sendJson(res, 404, { error: 'Secret not found.' });
      }
      return sendJson(res, 200, { ok: true, id: revealed.id, text: revealed.text, expiresAt: revealed.expiresAt });
    }

    const dropAckMatch = urlPath.match(/^\/api\/drop\/(drp_[0-9]+_[a-f0-9]+)\/ack$/);
    if (req.method === 'POST' && dropAckMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      const acked = dropStore.ackSecret(dropAckMatch[1], client.detectedDeviceId);
      if (!acked) return sendJson(res, 404, { error: 'Secret not found.' });
      return sendJson(res, 200, { ok: true });
    }

    const dropFileMatch = urlPath.match(/^\/api\/drop\/(drp_[0-9]+_[a-f0-9]+)\/file$/);
    if (req.method === 'GET' && dropFileMatch) {
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const item = dropStore.get(dropFileMatch[1]);
      if (!item || !canViewDropItem(item, client.detectedDeviceId) || (item.kind !== 'file' && item.kind !== 'image')) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const fp = dropStore.filePathFor(item.id);
      if (!fp || !fs.existsSync(fp)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const parsed = new URL(req.url || urlPath, 'http://localhost');
      const wantInline = parsed.searchParams.get('inline') === '1' && isInlineSafeImage(item.mimeType);
      const disp = wantInline ? 'inline' : 'attachment';
      const safeHeaderName = (item.fileName || 'file.bin').replace(/["\\]/g, '_');
      res.writeHead(200, {
        'Content-Type': wantInline ? item.mimeType : (item.mimeType || 'application/octet-stream'),
        'Content-Length': String(item.size),
        'Content-Disposition': `${disp}; filename="${safeHeaderName}"; filename*=UTF-8''${encodeURIComponent(item.fileName || 'file.bin')}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      });
      fs.createReadStream(fp).pipe(res);
      return;
    }

    const dropExtendMatch = urlPath.match(/^\/api\/drop\/(drp_[0-9]+_[a-f0-9]+)\/extend$/);
    if (req.method === 'POST' && dropExtendMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      const existing = dropStore.get(dropExtendMatch[1]);
      if (!existing || !canViewDropItem(existing, client.detectedDeviceId)) {
        return sendJson(res, 404, { error: 'Drop item not found.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      try {
        const item = dropStore.extend(dropExtendMatch[1], {
          hours: body?.hours,
          pinned: typeof body?.pinned === 'boolean' ? body.pinned : undefined,
        });
        if (!item) return sendJson(res, 404, { error: 'Drop item not found.' });
        return sendJson(res, 200, { ok: true, item });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    const dropDeleteMatch = urlPath.match(/^\/api\/drop\/(drp_[0-9]+_[a-f0-9]+)$/);
    if (req.method === 'DELETE' && dropDeleteMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const client = await resolveDropClient(req);
      if (!client.detectedDeviceId) {
        return sendJson(res, 403, { error: 'This device is not authorized for Drop.' });
      }
      const existing = dropStore.get(dropDeleteMatch[1]);
      if (!existing || !canDeleteDropItem(existing, client.detectedDeviceId)) {
        return sendJson(res, 404, { error: 'Drop item not found.' });
      }
      const removed = dropStore.remove(dropDeleteMatch[1]);
      if (!removed) return sendJson(res, 404, { error: 'Drop item not found.' });
      return sendJson(res, 200, { ok: true });
    }

    res.writeHead(404);
    res.end('Not found');
  });
}

async function start() {
  const bindHosts = ['127.0.0.1'];
  if (!LOCAL_ONLY) {
    const tsIp = await getTailscaleIp();
    if (tsIp && !bindHosts.includes(tsIp)) bindHosts.push(tsIp);
  }

  const servers = [];
  for (const host of bindHosts) {
    const srv = createServer();
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(PORT, host, () => {
        console.log(`[fleet-dashboard] Listening on http://${host}:${PORT}`);
        resolve();
      });
    });
    servers.push(srv);
  }

  // Warm initial sample & keep ring buffer alive in the background
  void getFleetCached(true);
  const bgTimer = setInterval(() => {
    void getFleetCached(true);
  }, HISTORY_INTERVAL_MS);
  bgTimer.unref();

  const dropSweepTimer = setInterval(() => {
    dropStore.sweepExpired();
  }, 5 * 60_000);
  dropSweepTimer.unref();

  const remind = () => accountStore
    .sendReminders((message) => pushStore.notifyAll({ ...message, tag: 'accounts' }))
    .catch((err) => console.error('[accounts] Reminder failed:', err.message));
  void remind();
  setInterval(remind, 15 * 60_000).unref();
  cloud.start();

  const shutdown = () => {
    dropStore.clearAllSecretTimers();
    shrinker.close();
    cleanupMacMetrics();
    for (const srv of servers) srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('[fleet-dashboard] Fatal startup error:', err);
  process.exit(1);
});
