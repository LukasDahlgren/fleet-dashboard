import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { collectMacStatus, setKeepAwake, sleepMac, cleanupMacMetrics } from './mac-metrics.mjs';
import { sendWakeOnLan } from './wol.mjs';
import { createPrefsStore, validatePrefs } from './prefs.mjs';
import { MAX_LAYOUT_BODY } from './layouts.mjs';
import { closeMacApp, listMacApps, macAppIcon, openMacApp, resolveApps } from './apps.mjs';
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
import { createLoginReminders } from './login-reminders.mjs';
import { createServiceRegistry } from './services/registry.mjs';
import { createTerminals } from './terminals.mjs';
import { createLiveTerminals, terminalAccess, terminalRefusal } from './terminal-live.mjs';
import { createCloud, validateCloudConfig } from './cloud/index.mjs';
import { allRemoteLinks, remoteLinks as machineRemoteLinks } from './remote.mjs';
import { installOrUpdateMac } from './tailremote.mjs';
import { applySavedScreens, canEnableScreen, dnsNameForMachine, loadSavedScreens, saveScreen, screenUrlFromDns } from './screen-setup.mjs';
import { t3Link, t3Repo } from './t3.mjs';
import { startScreenProxies } from './screen-proxy.mjs';
import { createUnlock } from './unlock.mjs';
import { createScreenFirewall, createScreenShare } from './screen-firewall.mjs';
import { createUpdates, setupLink } from './updates.mjs';
import { labNotes, labReady, machineHasEnergyModes, resolveLabs } from './labs.mjs';
import { createMachineIcons } from './machine-icons.mjs';
import { createFilesHandler, filesAccess } from './files.mjs';
import { addressRefusal, listenOnTailscale } from './address.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIG_PATH = process.env.FLEET_CONFIG || path.join(ROOT_DIR, 'config.json');
const PREFS_PATH = process.env.FLEET_PREFS || path.join(ROOT_DIR, 'prefs.json');
const DROP_DIR = process.env.FLEET_DROP_DIR || path.join(ROOT_DIR, 'data', 'drop');
const SCREEN_PATH = process.env.FLEET_SCREEN || path.join(path.dirname(DROP_DIR), 'screen.json');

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
applySavedScreens(config.machines, loadSavedScreens(SCREEN_PATH));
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
const loginReminders = createLoginReminders({ dataDir: DROP_DIR });
const logoStore = createLogoStore({ dataDir: DROP_DIR });
const updateAppPath = process.env.FLEET_UPDATE_APP || path.join(os.homedir(), '.local', 'bin', 'update-app');
let labs = resolveLabs(config, { updateAppPath, saved: prefsStore.get().labs });
function makeCloud() {
  return createCloud({
    config: labs.cloud ? config.cloud : null,
    dataDir: DROP_DIR,
    notify: (message) => pushStore.notifyAll(message),
    onUpdate: () => invalidateFleetCache(),
  });
}
let cloud = makeCloud();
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
const liveTerminals = createLiveTerminals({
  ...terminals,
  remove: async (machine, sessionId) => {
    await terminals.remove(machine, sessionId);
    invalidateFleetCache();
  },
});
const allowedTerminals = (() => {
  try {
    return terminalAccess(config.terminal);
  } catch (err) {
    console.error(`[terminal] Turned off: ${err.message}`);
    return null;
  }
})();
const updates = createUpdates({
  command: updateAppPath,
  dir: path.join(path.dirname(DROP_DIR), 'updates'),
});
/** Services that could have an update button but don't yet, with a T3 Code draft that adds it. */
async function updateSetupLinks() {
  const { fleetServices, projects } = fleetCache.data || await getFleetCached();
  // Only cloud apps have `launch`: the rest there are accounts, like Google Drive. Network is what the machines connect through.
  const apps = [...fleetServices, ...projects].filter((svc) => !svc.updateApp && svc.category !== 'network' && (svc.machineId !== 'cloud' || svc.launch !== undefined));
  return Object.fromEntries(apps.map((svc) => [svc.id, setupLink(chatRepo, svc)]).filter(([, link]) => link));
}
const hubHosts = config.machines.filter((m) => m.type === 'local-mac' && m.dnsName).map((m) => m.dnsName.toLowerCase());
const allowedFiles = (() => {
  try {
    return filesAccess(config.files, config.terminal);
  } catch (err) {
    console.error(`[files] Turned off: ${err.message}`);
    return null;
  }
})();
const handleFiles = createFilesHandler({ access: allowedFiles, hosts: hubHosts, machines: config.machines });
let remoteLinks = allRemoteLinks(config.machines);
const unlocker = createUnlock({
  machines: config.machines,
  ask: (machine, body) => fetchJson(`${machine.agentUrl.replace(/\/+$/, '')}/api/lock`, body ? { method: 'POST', body, timeoutMs: 6000 } : { timeoutMs: 6000 }),
});
let chatRepo = labs.t3 ? t3Repo(config.t3) : null;
let accountsRemindersStarted = false;
let accountsRemindersTimer = null;
function startAccountReminders() {
  if (!labs.accounts || accountsRemindersStarted) return;
  accountsRemindersStarted = true;
  const remind = () => accountStore
    .sendReminders((message) => pushStore.notifyAll({ ...message, tag: 'accounts' }))
    .catch((err) => console.error('[accounts] Reminder failed:', err.message));
  void remind();
  accountsRemindersTimer = setInterval(remind, 15 * 60_000);
  accountsRemindersTimer.unref();
}
function stopAccountReminders() {
  if (!accountsRemindersStarted) return;
  if (accountsRemindersTimer) clearInterval(accountsRemindersTimer);
  accountsRemindersTimer = null;
  accountsRemindersStarted = false;
}
function labsView() {
  const ready = labReady(config, { updateAppPath });
  return { labs, ready, notes: labNotes(labs, ready) };
}
function applyLabs() {
  const next = resolveLabs(config, { updateAppPath, saved: prefsStore.get().labs });
  const cloudChanged = next.cloud !== labs.cloud;
  labs = next;
  chatRepo = labs.t3 ? t3Repo(config.t3) : null;
  if (cloudChanged) {
    cloud.stop();
    cloud = makeCloud();
    cloud.start();
  }
  if (labs.accounts) startAccountReminders();
  else stopAccountReminders();
  invalidateFleetCache();
}
const machineIcons = createMachineIcons();
// Only the Hub's own Mac is shown through Direct Network.
const screenMac = config.machines.find((m) => m.type === 'local-mac' && m.remote?.phone);
const screenFirewall = screenMac && createScreenFirewall({
  notify: (message) => pushStore.notifyAll({ ...message, url: `/#/machine/${screenMac.id}`, tag: 'screen-firewall' }),
});
const screenShare = screenMac && createScreenShare({
  notify: (message) => pushStore.notifyAll({ ...message, url: `/#/machine/${screenMac.id}`, tag: 'screen-share' }),
  onChange: () => invalidateFleetCache(),
});
const PORT = Number(process.env.FLEET_PORT || config.port || 8788);
const LOCAL_ONLY = process.argv.includes('--local');

// The last 60 minutes, sampled about every 10 s
const HISTORY_WINDOW_MS = 60 * 60_000;
const HISTORY_INTERVAL_MS = 10_000;
const history = []; // { ts, totalW, machines: { [id]: { w, cpu, gpu } } }
let lastHistoryAt = 0;

let fleetCache = { at: 0, data: null };
let fleetGen = 0;
let inFlightFleet = null;
let inFlightFreshFleet = null; // { gen, promise }
const CACHE_TTL_MS = 2000;
const LOCAL_SSH_TTL_MS = 30_000;
const REMOTE_SSH_TTL_MS = 30_000;
let localSshCache = { at: 0, open: false };
let inFlightLocalSsh = null;
const remoteSshCache = new Map();         // host -> { at, open }
const inFlightRemoteSsh = new Map();      // host -> Promise<boolean>
const lastMachineOnline = new Map();      // machineId -> boolean
const activeModeTarget = new Map();       // machineId -> 'RemoteLow' | 'RemoteHigh' | 'Normal'
const activeRestart = new Map();          // machineId -> { startedAt, sawOffline }
const activeWake = new Map();             // machineId -> when a plain wake was sent; cleared once it answers
const WAKE_TIMEOUT_MS = 150_000;          // same as the clients' wake timeout
const autoShutdownRules = new Map();      // machineId -> rule
const WAKE_POLL_MS = Number(process.env.FLEET_WAKE_POLL_MS || 2500);
const WAKE_START_TIMEOUT_MS = Number(process.env.FLEET_WAKE_START_TIMEOUT_MS || 180_000);
const RESTART_TIMEOUT_MS = 120_000;

const fleetSseClients = new Set();        // { req, res, viewKey, viewer, lastEtag, hb }
const dropSseClients = new Set();         // { res, hb, unsub }
let lastClientActivityAt = 0;
let bgTimer = null;
let bgTimerTargetAt = 0;
let bgStopped = false;

function markClientActivity() {
  lastClientActivityAt = Date.now();
  bumpPollLoop();
}

function invalidateFleetCache({ refreshIfObserved = true } = {}) {
  fleetCache.at = 0;
  fleetGen += 1;
  bumpPollLoop();
  if (refreshIfObserved && fleetSseClients.size > 0 && !bgStopped) {
    void getFleetCached(true).catch(() => {});
  }
}

const serviceRegistry = createServiceRegistry({
  config,
  fetchJson,
  sendWakeOnLan,
  invalidateCache: () => invalidateFleetCache(),
  wakePollMs: WAKE_POLL_MS,
  wakeTimeoutMs: WAKE_START_TIMEOUT_MS,
  run,
  isTcpPortOpen,
  dropDeviceFor: (ips) => dropStore.getTargets().find((t) => t.tailscaleIp && ips.includes(normalizeIp(t.tailscaleIp)))?.id || null,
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

async function isLocalSshOpen() {
  const now = Date.now();
  if (localSshCache.at > 0 && now - localSshCache.at < LOCAL_SSH_TTL_MS) return localSshCache.open;
  if (!inFlightLocalSsh) {
    inFlightLocalSsh = isTcpPortOpen('127.0.0.1', 22, 400)
      .then((open) => {
        localSshCache = { at: Date.now(), open };
        return open;
      })
      .finally(() => {
        inFlightLocalSsh = null;
      });
  }
  return inFlightLocalSsh;
}

async function isRemoteSshOpen(host, { forceFresh = false } = {}) {
  if (!host) return false;
  const now = Date.now();
  const cached = remoteSshCache.get(host);
  if (!forceFresh && cached && now - cached.at < REMOTE_SSH_TTL_MS) {
    return cached.open;
  }
  if (!forceFresh && inFlightRemoteSsh.has(host)) {
    return inFlightRemoteSsh.get(host);
  }
  const job = isTcpPortOpen(host, 22, 600)
    .then((open) => {
      remoteSshCache.set(host, { at: Date.now(), open });
      return open;
    })
    .finally(() => {
      if (inFlightRemoteSsh.get(host) === job) inFlightRemoteSsh.delete(host);
    });
  inFlightRemoteSsh.set(host, job);
  return job;
}

const TAILSCALE_BINS = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', 'tailscale'];
let cachedTailscaleBin = null;

async function runTailscale(args, timeout = 3000) {
  if (cachedTailscaleBin) {
    const res = await run(cachedTailscaleBin, args, timeout);
    if (res.ok) return res;
    cachedTailscaleBin = null;
  }
  for (const bin of TAILSCALE_BINS) {
    const res = await run(bin, args, timeout);
    if (res.ok) {
      cachedTailscaleBin = bin;
      return res;
    }
  }
  return { ok: false, stdout: '' };
}

async function getTailscaleIp() {
  const res = await runTailscale(['ip', '-4'], 3000);
  if (res.ok) {
    const ip = res.stdout.trim().split(/\r?\n/)[0];
    if (/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return ip;
  }
  return null;
}

const TAILSCALE_PEERS_TTL_MS = 60_000;
let tailscalePeersCache = { at: 0, peers: { byIp: new Map(), list: [] } };
let statusFilePeersCache = { path: null, mtimeNs: -1n, size: -1n, ino: -1n, peers: { byIp: new Map(), list: [] } };
let inFlightTailscalePeers = null;

async function getTailscalePeers() {
  const statusFile = process.env.FLEET_TAILSCALE_STATUS_FILE;
  if (statusFile) {
    try {
      const st = await fs.promises.stat(statusFile, { bigint: true });
      if (
        statusFilePeersCache.path === statusFile
        && statusFilePeersCache.mtimeNs === st.mtimeNs
        && statusFilePeersCache.size === st.size
        && statusFilePeersCache.ino === st.ino
      ) {
        return statusFilePeersCache.peers;
      }
      const raw = await fs.promises.readFile(statusFile, 'utf8');
      const peers = parseTailscaleStatus(raw);
      statusFilePeersCache = { path: statusFile, mtimeNs: st.mtimeNs, size: st.size, ino: st.ino, peers };
      return peers;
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
      const res = await runTailscale(['status', '--json'], 2500);
      if (res.ok && res.stdout.trim()) {
        const peers = parseTailscaleStatus(res.stdout);
        tailscalePeersCache = { at: Date.now(), peers };
        return peers;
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
    role: machineCfg.role || 'Windows PC',
    online: true,
    ts: raw.ts || new Date().toISOString(),
    hostname: raw.hostname || machineCfg.name,
    macAddress: machineCfg.macAddress || null,
    lumexUrl: lumex.publicUrl || machineCfg.lumexUrl || null,
    mode,
    energyModes: machineHasEnergyModes(raw),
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
    // Agents before v5 don't report it. `host` is where its servers are reached from other devices.
    wsl: raw.wsl ? { ...raw.wsl, host: machineCfg.dnsName || extractHost(machineCfg.agentUrl) } : null,
    localAi: raw.localAi, // undefined before agent v10, null when it doesn't answer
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
  const prevOnline = lastMachineOnline.get(machineCfg.id);
  const wasOffline = prevOnline === false;
  const isTransitioning = isWaking(machineCfg.id)
    || Boolean(serviceRegistry.getWakePhaseForMachine(machineCfg.id))
    || activeRestart.has(machineCfg.id);
  const timeoutMs = (wasOffline && !isTransitioning) ? 1200 : (forceFresh ? 10_000 : 3500);
  let [res, sshOpen] = await Promise.all([
    fetchJson(statusUrl, { timeoutMs }),
    isRemoteSshOpen(host, { forceFresh }),
  ]);
  const nowOnline = Boolean(res.ok && res.data);
  if (prevOnline !== undefined && prevOnline !== nowOnline) {
    remoteSshCache.delete(host);
    if (!forceFresh) sshOpen = await isRemoteSshOpen(host, { forceFresh: true });
  }
  if (!nowOnline) {
    lastMachineOnline.set(machineCfg.id, false);
    return {
      id: machineCfg.id,
      kind: 'windows',
      name: machineCfg.name || 'Windows PC',
      role: machineCfg.role || 'Windows PC',
      online: false,
      sshReachable: sshOpen,
      ts: new Date().toISOString(),
      macAddress: machineCfg.macAddress || null,
      lumexUrl: machineCfg.lumexUrl || null,
      mode: 'Offline',
      energyModes: false,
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
  lastMachineOnline.set(machineCfg.id, true);
  activeWake.delete(machineCfg.id);
  const normalized = normalizeWinAgent(machineCfg, res.data);
  normalized.sshReachable = sshOpen;
  normalized.wakeStartPhase = serviceRegistry.getWakePhaseForMachine(machineCfg.id);
  normalized.restarting = activeRestart.has(machineCfg.id);
  return normalized;
}

async function fetchRemoteMacStatus(baseUrl) {
  const status = await fetchJson(`${baseUrl}/api/status`, { timeoutMs: 3000 });
  if (status.ok && status.data) return status;
  // Older setups pointed agentUrl at another Hub, which only served /api/local-mac.
  return fetchJson(`${baseUrl}/api/local-mac`, { timeoutMs: 3000 });
}

async function pollRemoteMac(machineCfg, forceFresh = false) {
  const baseUrl = machineCfg.agentUrl.replace(/\/+$/, '');
  const host = extractHost(baseUrl);
  const prevOnline = lastMachineOnline.get(machineCfg.id);
  let [res, sshOpen] = await Promise.all([
    fetchRemoteMacStatus(baseUrl),
    isRemoteSshOpen(host, { forceFresh }),
  ]);
  const nowOnline = Boolean(res.ok && res.data);
  if (prevOnline !== undefined && prevOnline !== nowOnline) {
    remoteSshCache.delete(host);
    if (!forceFresh) sshOpen = await isRemoteSshOpen(host, { forceFresh: true });
  }
  lastMachineOnline.set(machineCfg.id, nowOnline);
  if (!nowOnline) {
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
        const [status, sshOpen] = await Promise.all([collectMacStatus(m), isLocalSshOpen()]);
        return { ...status, sshReachable: sshOpen || Boolean(status.services?.SSH) };
      }
      if (m.type === 'remote-win') return pollWindowsMachine(m, forceFresh);
      if (m.type === 'remote-mac') return pollRemoteMac(m, forceFresh);
      return { id: m.id, name: m.name, online: false, sshReachable: false, error: `Unknown machine type: ${m.type}` };
    })
  );

  const [localServices] = await Promise.all([
    serviceRegistry.collectServices(results, { forceFresh }),
    ...results.map(async (m, i) => {
      m.terminal = allowedTerminals ? await terminals.view(config.machines[i], { online: m.online, fresh: forceFresh }) : undefined;
      m.remote = remoteLinks.get(m.id);
      m.screenCanEnable = canEnableScreen(config.machines[i]);
      m.t3Url = t3Link(chatRepo, config.machines[i]);
      Object.assign(m, await machineIcons.view(config.machines[i], m));
      if (m.id === screenMac?.id) {
        m.screenWarning = screenFirewall.warning();
        m.screenShare = screenShare.view();
      }
    }),
  ]);
  // Sorted by host: machines in config order, then each cloud provider.
  const hostOrder = (svc) => config.machines.findIndex((m) => m.id === svc.machineId);
  const machineById = new Map(results.map((m) => [m.id, m]));
  const visibleLocal = localServices.filter((svc) => {
    const spec = serviceRegistry.findSpec(svc.id);
    if (spec?.adapter !== 'local-ai') return true;
    const machine = machineById.get(svc.machineId);
    // Keep a configured Local AI while the PC is off, or while an older agent cannot say.
    if (!machine?.online || machine.localAi === undefined || machine.localAi) return true;
    // It runs in WSL. Hide it when this PC has neither Local AI nor WSL.
    return Boolean(machine.wsl);
  });
  const fleetServices = [...visibleLocal.sort((a, b) => hostOrder(a) - hostOrder(b)), ...cloud.services()];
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
    projects: cloud.projects(),
    machines: results,
    history,
    labs,
  };
}

function hasActiveTransitions() {
  return activeWake.size > 0
    || activeRestart.size > 0
    || activeModeTarget.size > 0
    || serviceRegistry.hasActiveTransitions();
}

function computePollIntervalMs() {
  if (hasActiveTransitions()) return 3000;
  if (fleetSseClients.size > 0 || (lastClientActivityAt > 0 && Date.now() - lastClientActivityAt < 20_000)) return 4000;
  if (autoShutdownRules.size > 0) return 15_000;
  return 60_000;
}

function scheduleNextPoll(delayMs = computePollIntervalMs()) {
  if (bgStopped) return;
  if (bgTimer) clearTimeout(bgTimer);
  bgTimerTargetAt = Date.now() + delayMs;
  bgTimer = setTimeout(async () => {
    bgTimer = null;
    bgTimerTargetAt = 0;
    if (bgStopped) return;
    try {
      await getFleetCached(true);
    } catch {
      // ignore transient background poll errors
    }
    scheduleNextPoll();
  }, delayMs);
  bgTimer.unref();
}

function bumpPollLoop() {
  if (bgStopped || !bgTimer) return;
  const desired = computePollIntervalMs();
  if (bgTimerTargetAt - Date.now() > desired + 250) {
    scheduleNextPoll(desired);
  }
}

async function getFleetCached(force = false, freshAgent = false) {
  const now = Date.now();
  if (!force && !freshAgent && fleetCache.data && now - fleetCache.at < CACHE_TTL_MS) {
    return fleetCache.data;
  }
  if (freshAgent) {
    if (inFlightFreshFleet && inFlightFreshFleet.gen === fleetGen) {
      return inFlightFreshFleet.promise;
    }
    const gen = fleetGen;
    const req = collectFleet(true)
      .then((data) => {
        if (gen === fleetGen || !fleetCache.data) {
          fleetCache = { at: Date.now(), data };
          broadcastFleetSse(data);
        }
        return data;
      });
    const entry = { gen, promise: req };
    inFlightFreshFleet = entry;
    inFlightFleet = req;
    req.finally(() => {
      if (inFlightFreshFleet === entry) inFlightFreshFleet = null;
      if (inFlightFleet === req) inFlightFleet = null;
    });
    return req;
  }
  if (!inFlightFleet) {
    const gen = fleetGen;
    const req = collectFleet(false)
      .then((data) => {
        if (gen === fleetGen || !fleetCache.data) {
          fleetCache = { at: Date.now(), data };
          broadcastFleetSse(data);
        }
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

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:javascript|json|manifest\+json)|image\/svg\+xml)/i;

function isCompressibleType(contentType) {
  return COMPRESSIBLE_RE.test(String(contentType || ''));
}

function pickEncoding(req) {
  const raw = String(req?.headers?.['accept-encoding'] || '');
  if (!raw) return null;
  let brQ = -1;
  let gzipQ = -1;
  for (const part of raw.split(',')) {
    const [encRaw, ...params] = part.trim().toLowerCase().split(';');
    const enc = encRaw.trim();
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    if (Number.isNaN(q)) continue;
    if (enc === 'br') brQ = q;
    else if (enc === 'gzip') gzipQ = q;
  }
  if (brQ > 0) return 'br';
  if (gzipQ > 0) return 'gzip';
  return null;
}

function etagMatches(req, etag) {
  const inm = req?.headers?.['if-none-match'];
  if (!inm || !etag) return false;
  const clean = (s) => s.trim().replace(/^W\//, '');
  const target = clean(etag);
  return inm.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || clean(t) === target;
  });
}

function makeWeakEtag(input) {
  return `W/"${crypto.createHash('sha1').update(input).digest('hex').slice(0, 16)}"`;
}

function compressBuffer(buf, enc) {
  if (enc === 'br') {
    return zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
  }
  if (enc === 'gzip') {
    return zlib.gzipSync(buf, { level: 6 });
  }
  return buf;
}

function compactMachine(m) {
  const out = {
    id: m.id,
    kind: m.kind,
    name: m.name,
    online: m.online,
    sshReachable: m.sshReachable,
  };
  if (m.terminal !== undefined) out.terminal = m.terminal;
  if (m.remote !== undefined) out.remote = m.remote;
  if (m.screenCanEnable) out.screenCanEnable = true;
  if (m.t3Url !== undefined) out.t3Url = m.t3Url;
  if (m.hardware !== undefined) out.hardware = m.hardware;
  if (m.artworkUrl !== undefined) out.artworkUrl = m.artworkUrl;
  if (m.kind === 'windows') {
    out.mode = m.mode;
    if (m.energyModes !== undefined) out.energyModes = m.energyModes;
    if (m.modeBusy !== undefined) out.modeBusy = m.modeBusy;
    if (m.modeTarget !== undefined) out.modeTarget = m.modeTarget;
    if (m.lumexTransition !== undefined) out.lumexTransition = m.lumexTransition;
    if (m.waking !== undefined) out.waking = m.waking;
    if (m.wakeStartPhase !== undefined) out.wakeStartPhase = m.wakeStartPhase;
    if (m.restarting !== undefined) out.restarting = m.restarting;
    if (m.autoShutdown !== undefined) out.autoShutdown = m.autoShutdown;
    if (m.sys) {
      out.sys = {
        cpuPct: m.sys.cpuPct,
        ramUsedGb: m.sys.ramUsedGb,
        ramTotalGb: m.sys.ramTotalGb,
        diskFreeGb: m.sys.diskFreeGb,
        diskTotalGb: m.sys.diskTotalGb,
      };
    }
    if (m.gpu) out.gpu = { utilPct: m.gpu.utilPct };
  } else {
    if (m.cpuPct !== undefined) out.cpuPct = m.cpuPct;
    if (m.ramUsedGb !== undefined) out.ramUsedGb = m.ramUsedGb;
    if (m.ramTotalGb !== undefined) out.ramTotalGb = m.ramTotalGb;
    if (m.diskFreeGb !== undefined) out.diskFreeGb = m.diskFreeGb;
    if (m.diskTotalGb !== undefined) out.diskTotalGb = m.diskTotalGb;
    if (m.keepAwake !== undefined) out.keepAwake = m.keepAwake;
    if (m.gpu) out.gpu = { utilPct: m.gpu.utilPct };
  }
  return out;
}

function compactService(s) {
  const out = {
    id: s.id,
    name: s.name,
    icon: s.icon,
    category: s.category,
    machineId: s.machineId,
    machineName: s.machineName,
    running: s.running,
    degraded: s.degraded,
    statusText: s.statusText,
    url: s.url,
  };
  if (s.parentId) out.parentId = s.parentId;
  if (s.streaming !== undefined) out.streaming = s.streaming;
  if (s.transition !== undefined) out.transition = s.transition;
  if (s.busy !== undefined) out.busy = s.busy;
  if (s.startAction !== undefined) out.startAction = s.startAction;
  if (s.stopAction !== undefined) out.stopAction = s.stopAction;
  return out;
}

function parseFleetViewKey(urlStr) {
  const parsed = new URL(urlStr || '/api/fleet', 'http://localhost');
  const rawView = parsed.searchParams.get('view');
  const view = rawView === 'web' || rawView === 'compact' ? rawView : 'default';
  const includeHistory = parsed.searchParams.get('history') === '1';
  return {
    force: parsed.searchParams.get('fresh') === '1',
    view,
    includeHistory,
    viewKey: includeHistory ? `${view}+history` : view,
  };
}

const MENU_BAR_SURFACES = {
  sections: 'menubar',
  machines: 'menubar-machines',
  cards: 'menubar-cards',
  services: 'menubar-services',
  network: 'menubar-network',
};
/** How Fleet.app arranges its menu bar popover. The app does the arranging, because it needs every machine and service for other things. */
function menuBarLayout({ layouts }) {
  const saved = Object.entries(MENU_BAR_SURFACES)
    .filter(([, surface]) => layouts[surface])
    .map(([key, surface]) => {
      const { order, hidden, options } = layouts[surface];
      const entry = { order, hidden };
      if (options && Object.keys(options).length) entry.options = options;
      return [key, entry];
    });
  return saved.length ? { menuBar: Object.fromEntries(saved) } : {};
}

/** Applies UI-saved parent groupings on top of config defaults. */
function applyServiceParents(list, overrides) {
  if (!overrides || !Object.keys(overrides).length) return list;
  return list.map((svc) => {
    if (!Object.hasOwn(overrides, svc.id)) return svc;
    const parentId = overrides[svc.id];
    if (!parentId || parentId === svc.id) {
      if (!('parentId' in svc)) return svc;
      const { parentId: _dropped, ...rest } = svc;
      return rest;
    }
    return svc.parentId === parentId ? svc : { ...svc, parentId };
  });
}

/** What clients see: pins resolved to live state. The full process list has its own endpoint. */
function buildFleetView(data, prefs, viewKey) {
  const includeHistory = viewKey.endsWith('+history');
  const view = includeHistory ? viewKey.slice(0, -'+history'.length) : viewKey;
  const fleetServices = applyServiceParents(data.fleetServices, prefs.serviceParents);
  const projects = applyServiceParents(data.projects, prefs.serviceParents);
  if (view === 'compact') {
    return {
      ts: data.ts,
      hubName: data.hubName,
      machines: data.machines.map(compactMachine),
      fleetServices: fleetServices.map(compactService),
      ...menuBarLayout(prefs),
      ...(includeHistory ? { history: data.history } : {}),
    };
  }
  if (view === 'web') {
    return {
      ts: data.ts,
      hubName: data.hubName,
      fleetServices,
      projects,
      prefs,
      labs: data.labs,
      machines: data.machines.map(({ processes = null, topProcs = [], runningApps, ...machine }) => ({
        ...machine,
        apps: supportsApps(findMachine(machine.id))
          ? resolveApps(prefs.apps[machine.id], { online: machine.online, processes, runningApps })
          : undefined,
      })),
      ...(includeHistory ? { history: data.history } : {}),
    };
  }
  return {
    ts: data.ts,
    hubName: data.hubName,
    summary: data.summary,
    fleetServices,
    projects,
    prefs,
    labs: data.labs,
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
    ...(includeHistory ? { history: data.history } : {}),
  };
}

function hashableViewPayload(payload) {
  const { ts: _ts, machines, ...rest } = payload;
  return {
    ...rest,
    machines: Array.isArray(machines)
      ? machines.map(({ ts: _mts, ...m }) => m)
      : machines,
  };
}

/** The machine this request comes from, if it has a screen. Its own screen is left out of what it gets. */
async function screenViewer(req) {
  if (!remoteLinks.size) return '';
  const { detectedDeviceId } = await resolveDropClient(req);
  return remoteLinks.has(detectedDeviceId) ? detectedDeviceId : '';
}

let fleetEncodedMemo = { data: null, prefs: null, views: new Map() };

function getEncodedFleetView(data, viewKey = 'default', viewer = '') {
  const prefs = prefsStore.get();
  if (fleetEncodedMemo.data !== data || fleetEncodedMemo.prefs !== prefs) {
    fleetEncodedMemo = { data, prefs, views: new Map() };
  }
  const memoKey = `${viewKey}|${viewer}`;
  let encoded = fleetEncodedMemo.views.get(memoKey);
  if (encoded) return encoded;
  const payload = buildFleetView(data, prefs, viewKey);
  if (viewer) payload.machines = payload.machines.map((m) => (m.id === viewer ? { ...m, remote: undefined } : m));
  const rawStr = JSON.stringify(payload);
  const raw = Buffer.from(rawStr, 'utf8');
  const etag = makeWeakEtag(JSON.stringify(hashableViewPayload(payload)));
  encoded = { etag, rawStr, raw, gzip: null, br: null };
  fleetEncodedMemo.views.set(memoKey, encoded);
  return encoded;
}

function broadcastFleetSse(data) {
  if (!data || fleetSseClients.size === 0) return;
  for (const client of [...fleetSseClients]) {
    if (client.res.writableEnded || client.req.destroyed) {
      clearInterval(client.hb);
      fleetSseClients.delete(client);
      continue;
    }
    const encoded = getEncodedFleetView(data, client.viewKey, client.viewer);
    if (encoded.etag === client.lastEtag) continue;
    client.lastEtag = encoded.etag;
    client.res.write(`event: fleet\nid: ${encoded.etag}\ndata: ${encoded.rawStr}\n\n`);
  }
}

function sendEncodedJson(req, res, status, encoded, { cacheControl = 'private, no-cache' } = {}) {
  const headers = {
    'Cache-Control': cacheControl,
    ETag: encoded.etag,
    Vary: 'Accept-Encoding',
  };
  if (etagMatches(req, encoded.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let body = encoded.raw;
  let enc = null;
  if (encoded.raw.length >= 1024) {
    enc = pickEncoding(req);
    if (enc === 'br') {
      if (!encoded.br) encoded.br = compressBuffer(encoded.raw, 'br');
      body = encoded.br;
    } else if (enc === 'gzip') {
      if (!encoded.gzip) encoded.gzip = compressBuffer(encoded.raw, 'gzip');
      body = encoded.gzip;
    }
  }
  headers['Content-Type'] = 'application/json; charset=utf-8';
  headers['Content-Length'] = String(body.length);
  if (enc) headers['Content-Encoding'] = enc;
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(res, status, payload, { req = null, etag = false, cacheControl = 'no-store' } = {}) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Cache-Control': cacheControl,
  };
  if (req) headers.Vary = 'Accept-Encoding';
  if (etag) {
    const tag = typeof etag === 'string' ? etag : makeWeakEtag(raw);
    headers.ETag = tag;
    if (req && etagMatches(req, tag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  let body = raw;
  let enc = null;
  if (req && raw.length >= 1024) {
    enc = pickEncoding(req);
    if (enc) {
      body = compressBuffer(raw, enc);
      headers['Content-Encoding'] = enc;
    }
  }
  headers['Content-Type'] = 'application/json; charset=utf-8';
  headers['Content-Length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(body);
}

/** A machine's picture. One that's only a guess is asked for again each time, so the right one shows up once it's known. */
function sendArtwork(req, res, art) {
  const headers = {
    'Cache-Control': art.sure === false ? 'private, no-cache' : 'private, max-age=3600, stale-while-revalidate=86400',
    ETag: art.etag,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  };
  if (etagMatches(req, art.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Type': art.type, 'Content-Length': String(art.body.length) });
  res.end(art.body);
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

const staticCache = new Map(); // fullPath -> { mtimeMs, size, etag, contentType, compressible, raw, gzip, br }

async function serveStaticFile(req, res, full, { cacheControl, extraHeaders = {} } = {}) {
  let st;
  try {
    st = await fs.promises.stat(full);
  } catch {
    staticCache.delete(full);
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  let entry = staticCache.get(full);
  if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
    let raw;
    try {
      raw = await fs.promises.readFile(full);
    } catch {
      staticCache.delete(full);
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';
    const compressible = isCompressibleType(contentType) && raw.length >= 1024;
    entry = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      etag: `W/"${st.size}-${Math.trunc(st.mtimeMs)}"`,
      contentType,
      compressible,
      raw,
      gzip: null,
      br: null,
    };
    staticCache.set(full, entry);
  }
  const headers = {
    'Cache-Control': cacheControl,
    ETag: entry.etag,
    ...extraHeaders,
  };
  if (entry.compressible) headers.Vary = 'Accept-Encoding';
  if (etagMatches(req, entry.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let body = entry.raw;
  let enc = null;
  if (entry.compressible) {
    enc = pickEncoding(req);
    if (enc === 'br') {
      if (!entry.br) entry.br = compressBuffer(entry.raw, 'br');
      body = entry.br;
    } else if (enc === 'gzip') {
      if (!entry.gzip) entry.gzip = compressBuffer(entry.raw, 'gzip');
      body = entry.gzip;
    }
  }
  headers['Content-Type'] = entry.contentType;
  headers['Content-Length'] = String(body.length);
  if (enc) headers['Content-Encoding'] = enc;
  res.writeHead(200, headers);
  res.end(body);
}

function serveStatic(req, res, relPath, extraHeaders = {}) {
  const safeName = path.basename(relPath);
  const full = path.join(PUBLIC_DIR, safeName);
  const ext = path.extname(safeName).toLowerCase();
  const cacheControl = ext === '.html' || safeName === 'sw.js' ? 'no-cache' : 'public, max-age=3600';
  return serveStaticFile(req, res, full, { cacheControl, extraHeaders });
}

function findMachine(id) {
  return config.machines.find((m) => m.id === id) || null;
}

const supportsApps = (machine) => machine?.type === 'local-mac' || machine?.type === 'remote-win' || machine?.type === 'remote-mac';

const INSTALLED_APPS_TTL_MS = 60_000;
const installedAppsCache = new Map(); // machineId -> { at, apps }
const inFlightInstalledApps = new Map(); // machineId -> Promise

/** Every app installed on the machine, as [{ id, name, process }]. */
async function listInstalledApps(machine, { fresh = false } = {}) {
  const now = Date.now();
  const cached = installedAppsCache.get(machine.id);
  if (!fresh && cached && now - cached.at < INSTALLED_APPS_TTL_MS) {
    return cached.apps;
  }
  if (!fresh && inFlightInstalledApps.has(machine.id)) {
    return inFlightInstalledApps.get(machine.id);
  }
  const job = (async () => {
    if (machine.type === 'local-mac') return listMacApps();
    const res = await fetchJson(`${machine.agentUrl.replace(/\/+$/, '')}/api/apps`, { timeoutMs: 18_000 });
    if (res.ok && Array.isArray(res.data?.apps)) return res.data.apps;
    if (res.status === 404) throw new Error(`Update the agent on ${machine.name || 'this machine'} to use app shortcuts.`);
    throw new Error(res.data?.error || `${machine.name || 'This machine'} didn't answer.`);
  })()
    .then((apps) => {
      installedAppsCache.set(machine.id, { at: Date.now(), apps });
      return apps;
    })
    .catch((err) => {
      installedAppsCache.delete(machine.id);
      throw err;
    })
    .finally(() => {
      if (inFlightInstalledApps.get(machine.id) === job) inFlightInstalledApps.delete(machine.id);
    });
  inFlightInstalledApps.set(machine.id, job);
  return job;
}

/** Apps on the Mac the Hub runs on. Their icons also stand in for the same apps on other machines. */
let hubApps = { at: 0, apps: null };
function listHubApps() {
  if (!hubApps.apps || Date.now() - hubApps.at >= INSTALLED_APPS_TTL_MS) hubApps = { at: Date.now(), apps: listMacApps() };
  return hubApps.apps;
}

async function handleAppAction(machine, action, body) {
  const appId = String(body?.app || '');
  if (action === 'app-add') {
    const app = (await listInstalledApps(machine)).find((a) => a.id === appId);
    if (!app) return { status: 404, data: { error: 'That app is not installed.' } };
    prefsStore.addApp(machine.id, app);
    if (fleetCache.data) broadcastFleetSse(fleetCache.data);
    return { status: 200, data: { ok: true } };
  }
  const saved = (prefsStore.get().apps[machine.id] || []).find((a) => a.id === appId);
  if (!saved) return { status: 404, data: { error: 'That app is not on this machine\'s list.' } };
  if (action === 'app-remove') {
    prefsStore.removeApp(machine.id, appId);
    installedAppsCache.delete(machine.id);
    if (fleetCache.data) broadcastFleetSse(fleetCache.data);
    return { status: 200, data: { ok: true } };
  }
  const open = action === 'app-open';
  if (machine.type === 'local-mac') {
    const result = await (open ? openMacApp(saved) : closeMacApp(saved));
    invalidateFleetCache();
    return { status: 200, data: { ok: true, ...result } };
  }
  const res = await fetchJson(`${machine.agentUrl.replace(/\/+$/, '')}/api/apps`, {
    method: 'POST', body: { action: open ? 'open' : 'close', id: appId }, timeoutMs: 45_000,
  });
  invalidateFleetCache();
  if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || `${saved.name} didn't respond.` } };
  return { status: 200, data: res.data };
}

const APP_ACTIONS = new Set(['app-add', 'app-remove', 'app-open', 'app-close']);
let screenEnableBusy = false;

async function enableScreen(machine) {
  if (!canEnableScreen(machine)) return { status: 400, data: { error: 'Screen is only available on a Mac or a Windows PC with the agent.' } };
  if (screenEnableBusy) return { status: 409, data: { error: 'Screen is already being turned on.' } };
  screenEnableBusy = true;
  try {
    let installed;
    if (machine.type === 'local-mac') {
      installed = await installOrUpdateMac();
    } else {
      const res = await fetchJson(`${machine.agentUrl.replace(/\/+$/, '')}/api/screen`, { method: 'POST', body: {}, timeoutMs: 120_000 });
      if (res.status === 404) return { status: 502, data: { error: `Update the agent on ${machine.name || 'this machine'} to turn Screen on.` } };
      if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || `TailRemote could not be installed on ${machine.name || 'this machine'}.` } };
      installed = res.data;
    }
    if (!machine.remote?.url) {
      const peers = await getTailscalePeers();
      machine.remote = { ...(machine.remote || {}), url: screenUrlFromDns(dnsNameForMachine(machine, peers)) };
      saveScreen(SCREEN_PATH, machine.id, machine.remote.url);
      remoteLinks = allRemoteLinks(config.machines);
    }
    invalidateFleetCache();
    const links = machineRemoteLinks(machine);
    return { status: 200, data: { ok: true, ...installed, url: links?.url, remote: links } };
  } catch (err) {
    return { status: 502, data: { error: String(err?.message || err) } };
  } finally {
    screenEnableBusy = false;
  }
}

async function handleAction(machineId, body) {
  const machine = findMachine(machineId);
  if (!machine) return { status: 404, data: { error: `Unknown machine: ${machineId}` } };

  const action = String(body?.action || '');

  if (APP_ACTIONS.has(action) && supportsApps(machine)) return handleAppAction(machine, action, body);

  if (action === 'terminal-open') {
    try {
      const url = await terminals.open(machine);
      invalidateFleetCache();
      return { status: 200, data: url ? { ok: true, url } : { ok: true } };
    } catch (err) {
      return { status: 502, data: { error: err.message } };
    }
  }

  if (action === 'screen-enable') return enableScreen(machine);

  // Service actions (generic "service:<id>:<op>" and legacy "lumex-*")
  const parsedSvc = serviceRegistry.parseServiceAction(machineId, action);
  if (parsedSvc) {
    return serviceRegistry.executeServiceAction(parsedSvc.spec, parsedSvc.op, body);
  }

  // Local Mac actions
  if (machine.type === 'local-mac') {
    if (action === 'keep-awake') {
      const res = setKeepAwake(Boolean(body?.enabled));
      invalidateFleetCache();
      return { status: 200, data: { ok: true, ...res } };
    }
    if (action === 'screen-share' && machine.id === screenMac?.id) {
      if (typeof body?.enabled !== 'boolean') return { status: 400, data: { error: 'enabled must be true or false.' } };
      const res = await screenShare.set(body.enabled);
      invalidateFleetCache();
      return res;
    }
    if (action === 'sleep') {
      const res = sleepMac();
      invalidateFleetCache();
      return { status: 200, data: { ok: true, message: `Putting ${machine.name} to sleep…`, ...res } };
    }
    return { status: 400, data: { error: `Unsupported Mac action: ${action}` } };
  }

  // Another Mac, through its agent
  if (machine.type === 'remote-mac') {
    if (!machine.agentUrl) return { status: 400, data: { error: 'The Mac agent is not set up.' } };
    const baseUrl = machine.agentUrl.replace(/\/+$/, '');
    if (action === 'keep-awake') {
      const res = await fetchJson(`${baseUrl}/api/keep-awake`, { method: 'POST', body: { enabled: Boolean(body?.enabled) }, timeoutMs: 8000 });
      invalidateFleetCache();
      if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || 'Keep awake failed.' } };
      return { status: 200, data: res.data };
    }
    if (action === 'sleep') {
      const res = await fetchJson(`${baseUrl}/api/power`, { method: 'POST', body: { action: 'sleep' }, timeoutMs: 8000 });
      invalidateFleetCache();
      if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || 'Sleep failed.' } };
      return { status: 200, data: { ok: true, message: `Putting ${machine.name} to sleep…`, ...res.data } };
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
      invalidateFleetCache();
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
      invalidateFleetCache();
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
      bumpPollLoop();
      try {
        const res = await fetchJson(`${baseUrl}/api/mode`, { method: 'POST', body: { mode }, timeoutMs: 36_000 });
        invalidateFleetCache();
        if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || 'Mode change failed.' } };
        return { status: 200, data: res.data };
      } finally {
        activeModeTarget.delete(machine.id);
      }
    }

    if (action === 'wsl-start' || action === 'wsl-container') {
      const command = action === 'wsl-start' ? { action: 'start' }
        : { container: String(body?.container || ''), action: String(body?.op || '') };
      const res = await fetchJson(`${baseUrl}/api/wsl`, { method: 'POST', body: command, timeoutMs: 60_000 });
      invalidateFleetCache();
      if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || 'WSL didn\'t respond.' } };
      return { status: 200, data: res.data };
    }

    if (action === 'shutdown' || action === 'restart') {
      serviceRegistry.cancelWakeJobsForMachine(machine.id);
      activeWake.delete(machine.id);
      autoShutdownRules.delete(machine.id);
      const res = await fetchJson(`${baseUrl}/api/power`, { method: 'POST', body: { action }, timeoutMs: 8000 });
      if (res.ok && action === 'restart') {
        activeRestart.set(machine.id, { startedAt: Date.now(), sawOffline: false });
      }
      invalidateFleetCache();
      if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || `${action} failed.` } };
      return { status: 200, data: res.data };
    }

    return { status: 400, data: { error: `Unsupported PC action: ${action}` } };
  }

  return { status: 400, data: { error: `No actions supported for ${machine.type}` } };
}

const THUMB_ELIGIBLE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const inFlightThumbs = new Map(); // itemId -> Promise<string | null>

function ensureDropThumb(item, sourcePath) {
  const cleanMime = String(item.mimeType || '').split(';')[0].trim().toLowerCase();
  if (!THUMB_ELIGIBLE_MIMES.has(cleanMime)) return Promise.resolve(null);
  const thumbPath = dropStore.thumbPathFor(item.id);
  if (!thumbPath) return Promise.resolve(null);
  if (inFlightThumbs.has(item.id)) return inFlightThumbs.get(item.id);
  const job = (async () => {
    try {
      const existing = await fs.promises.stat(thumbPath);
      if (existing.size > 0) return thumbPath;
    } catch {
      // not generated yet
    }
    const tmpPath = `${thumbPath}.${process.pid}.${Date.now()}.part`;
    try {
      await fs.promises.mkdir(dropStore.thumbsDir, { recursive: true, mode: 0o700 });
      const res = await run('/usr/bin/sips', ['-Z', '640', '-s', 'format', 'jpeg', '-s', 'formatOptions', '75', sourcePath, '--out', tmpPath], 15_000);
      if (!res.ok) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        return null;
      }
      const st = await fs.promises.stat(tmpPath).catch(() => null);
      if (!st || st.size <= 0) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        return null;
      }
      await fs.promises.rename(tmpPath, thumbPath);
      return thumbPath;
    } catch {
      await fs.promises.unlink(tmpPath).catch(() => {});
      return null;
    }
  })().finally(() => {
    if (inFlightThumbs.get(item.id) === job) inFlightThumbs.delete(item.id);
  });
  inFlightThumbs.set(item.id, job);
  return job;
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return { invalid: true };
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return { invalid: true };
  if (totalSize <= 0) return { invalid: true };
  let start;
  let end;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
    return { invalid: true };
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

function createServer() {
  return http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    const wrongAddress = addressRefusal(req, { hosts: hubHosts });
    if (wrongAddress) {
      req.resume();
      return sendJson(res, 403, { error: wrongAddress });
    }

    if (req.method === 'GET' && urlPath === '/') return serveStatic(req, res, 'index.html', { 'Content-Security-Policy': "frame-ancestors 'self'" });
    // Opening it starts the app, so no other site may show it in a frame.
    if (req.method === 'GET' && urlPath === '/launch') return serveStatic(req, res, 'launch.html', { 'Content-Security-Policy': "frame-ancestors 'none'" });
    if (req.method === 'GET' && urlPath === '/sw.js') return serveStatic(req, res, 'sw.js', { 'Service-Worker-Allowed': '/' });
    if (req.method === 'GET' && urlPath === '/manifest.json') return serveStatic(req, res, 'manifest.json');
    if (req.method === 'GET' && urlPath === '/icon.svg') return serveStatic(req, res, 'icon.svg');
    if (req.method === 'GET' && urlPath === '/apple-touch-icon.png') return serveStatic(req, res, 'apple-touch-icon.png');
    if (req.method === 'GET' && urlPath === '/lumex-icon.png') return serveStatic(req, res, 'lumex-icon.png');
    if (req.method === 'GET' && urlPath === '/terminal-enhancements.js') return serveStatic(req, res, 'terminal-enhancements.js');
    if (req.method === 'GET' && urlPath === '/terminal-enhancements.css') return serveStatic(req, res, 'terminal-enhancements.css');
    // Checked for changes every time, so these never run with an older copy of each other.
    if (req.method === 'GET' && /^\/files-(?:ui\.js|ui\.css|parts\.js|preview\.js|formats\.js)$/.test(urlPath)) return serveStatic(req, res, urlPath, { 'Cache-Control': 'no-cache' });
    if (req.method === 'GET' && /^\/[a-z0-9]{1,32}-panel\.(?:js|css)$/.test(urlPath)) return serveStatic(req, res, urlPath, { 'Cache-Control': 'no-cache' });
    const iconMatch = urlPath.match(/^\/icons\/([a-z0-9][a-z0-9_-]{0,47}\.(?:png|svg))$/i);
    if (req.method === 'GET' && iconMatch) {
      const full = path.join(PUBLIC_DIR, 'icons', path.basename(iconMatch[1]));
      return serveStaticFile(req, res, full, { cacheControl: 'public, max-age=3600' });
    }

    if (req.method === 'GET' && urlPath === '/api/health') {
      return sendJson(res, 200, { ok: true, ts: new Date().toISOString() });
    }

    if (req.method === 'GET' && urlPath === '/api/local-mac') {
      const localMac = config.machines.find((m) => m.type === 'local-mac');
      if (!localMac) return sendJson(res, 404, { error: 'No local Mac configured' });
      try {
        return sendJson(res, 200, await collectMacStatus(localMac), { req });
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    if (req.method === 'GET' && urlPath === '/api/fleet') {
      markClientActivity();
      try {
        const { force, viewKey } = parseFleetViewKey(req.url);
        const [data, viewer] = await Promise.all([getFleetCached(force, force), screenViewer(req)]);
        const encoded = getEncodedFleetView(data, viewKey, viewer);
        return sendEncodedJson(req, res, 200, encoded);
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    if (req.method === 'GET' && urlPath === '/api/fleet/events') {
      markClientActivity();
      const { viewKey } = parseFleetViewKey(req.url);
      const viewer = await screenViewer(req);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      let initialData = fleetCache.data;
      if (!initialData) {
        try {
          initialData = await getFleetCached();
        } catch {
          if (!res.writableEnded) res.end();
          return;
        }
      }
      if (res.writableEnded || req.destroyed) return;
      const initialEncoded = getEncodedFleetView(initialData, viewKey, viewer);
      res.write(`event: fleet\nid: ${initialEncoded.etag}\ndata: ${initialEncoded.rawStr}\n\n`);
      const hb = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 25_000);
      hb.unref();
      const client = { req, res, viewKey, viewer, lastEtag: initialEncoded.etag, hb };
      fleetSseClients.add(client);
      bumpPollLoop();
      req.on('close', () => {
        clearInterval(hb);
        fleetSseClients.delete(client);
      });
      return;
    }

    const processesMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/processes$/);
    if (req.method === 'GET' && processesMatch) {
      markClientActivity();
      try {
        const machine = (await getFleetCached()).machines.find((m) => m.id === processesMatch[1]);
        if (!machine) return sendJson(res, 404, { error: `Unknown machine: ${processesMatch[1]}` });
        // complete: false means only the busiest processes are known (older agent or offline).
        return sendJson(res, 200, {
          complete: Array.isArray(machine.processes),
          processes: machine.processes || machine.topProcs || [],
        }, { req, etag: true, cacheControl: 'private, no-cache' });
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    const appsMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/apps$/);
    if (req.method === 'GET' && appsMatch) {
      markClientActivity();
      const machine = findMachine(appsMatch[1]);
      if (!supportsApps(machine)) return sendJson(res, 404, { error: 'No app shortcuts for this machine.' });
      try {
        const fresh = new URL(req.url || urlPath, 'http://localhost').searchParams.get('fresh') === '1';
        const apps = await listInstalledApps(machine, { fresh });
        return sendJson(res, 200, { apps: apps.map(({ id, name }) => ({ id, name })) }, { req, etag: true, cacheControl: 'private, no-cache' });
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }

    const artworkMatch = urlPath.match(/^\/api\/machines\/([^/]+)\/artwork$/);
    if (req.method === 'GET' && artworkMatch) {
      let machine = null;
      try {
        machine = findMachine(decodeURIComponent(artworkMatch[1]));
      } catch {
        // not a valid id, so no machine has it
      }
      if (!machine) return sendJson(res, 404, { error: 'Unknown machine.' });
      return sendArtwork(req, res, await machineIcons.forMachine(machine));
    }

    const artworkKindMatch = urlPath.match(/^\/api\/machine-artwork\/([^/]+)$/);
    if (req.method === 'GET' && artworkKindMatch) {
      const art = await machineIcons.artwork(artworkKindMatch[1]);
      if (!art) return sendJson(res, 404, { error: 'Unknown kind of hardware.' });
      return sendArtwork(req, res, art);
    }

    if (req.method === 'GET' && urlPath === '/api/app-icon') {
      const name = new URL(req.url, 'http://localhost').searchParams.get('name') || '';
      const png = await macAppIcon(name, await listHubApps());
      if (!png) return sendJson(res, 404, { error: 'No icon for that app.' });
      const headers = { 'Cache-Control': 'private, max-age=86400', ETag: makeWeakEtag(png), 'X-Content-Type-Options': 'nosniff' };
      if (etagMatches(req, headers.ETag)) {
        res.writeHead(304, headers);
        return res.end();
      }
      res.writeHead(200, { ...headers, 'Content-Type': 'image/png', 'Content-Length': String(png.length) });
      return res.end(png);
    }

    if (req.method === 'POST' && urlPath === '/api/prefs') {
      markClientActivity();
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
        const prefs = prefsStore.update(clean);
        if (fleetCache.data) broadcastFleetSse(fleetCache.data);
        return sendJson(res, 200, { ok: true, prefs });
      } catch (err) {
        return sendJson(res, 500, { error: `Could not save preferences: ${err.message}` });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/quick-access') {
      markClientActivity();
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      try {
        const { id, pinned } = (await readJsonBody(req)) || {};
        if (typeof id !== 'string' || typeof pinned !== 'boolean') throw new Error('Expected { id, pinned }.');
        // Ids rarely change, so don't wait for every machine to answer again.
        const { fleetServices, projects } = fleetCache.data || await getFleetCached();
        if (pinned && ![...fleetServices, ...projects].some((s) => s.id === id)) return sendJson(res, 404, { error: `Unknown project: ${id}` });
        const prefs = prefsStore.setQuickAccess(id, pinned);
        if (fleetCache.data) broadcastFleetSse(fleetCache.data);
        return sendJson(res, 200, { ok: true, prefs });
      } catch (err) {
        return sendJson(res, err.code ? 500 : 400, { error: err.message });
      }
    }

    if (req.method === 'GET' && urlPath === '/api/labs') {
      return sendJson(res, 200, labsView());
    }

    if (req.method === 'POST' && urlPath === '/api/labs') {
      markClientActivity();
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      try {
        const { id, on } = (await readJsonBody(req)) || {};
        if (typeof id !== 'string' || typeof on !== 'boolean') throw new Error('Expected { id, on }.');
        if (id === 'cloud' && on && config.cloud != null) validateCloudConfig(config.cloud);
        prefsStore.setLab(id, on);
        applyLabs();
        return sendJson(res, 200, { ok: true, ...labsView() });
      } catch (err) {
        return sendJson(res, err.code ? 500 : 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/layout') {
      markClientActivity();
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      try {
        const prefs = prefsStore.setLayout(await readJsonBody(req, MAX_LAYOUT_BODY));
        if (fleetCache.data) broadcastFleetSse(fleetCache.data);
        return sendJson(res, 200, { ok: true, prefs });
      } catch (err) {
        return sendJson(res, err.code ? 500 : 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/service-parent') {
      markClientActivity();
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      try {
        const { id, parentId = null } = (await readJsonBody(req)) || {};
        if (typeof id !== 'string' || (parentId !== null && typeof parentId !== 'string')) {
          throw new Error('Expected { id, parentId }.');
        }
        const base = fleetCache.data || await getFleetCached();
        const rawAll = [...base.fleetServices, ...base.projects];
        const currentAll = applyServiceParents(rawAll, prefsStore.get().serviceParents);
        const rawChild = rawAll.find((s) => s.id === id);
        if (parentId !== null) {
          if (!rawChild) return sendJson(res, 404, { error: `Unknown service: ${id}` });
          if (parentId === id) throw new Error('A service cannot be its own parent.');
          const target = currentAll.find((s) => s.id === parentId);
          if (!target) return sendJson(res, 404, { error: `Unknown parent service: ${parentId}` });
          if (target.parentId) throw new Error(`${target.name} is already under another service.`);
          if (currentAll.some((s) => s.parentId === id)) throw new Error(`Remove sub-services from ${rawChild.name} first.`);
        }
        const prefs = prefsStore.setServiceParent(id, parentId, { clearToNull: Boolean(rawChild?.parentId) });
        if (fleetCache.data) broadcastFleetSse(fleetCache.data);
        return sendJson(res, 200, { ok: true, prefs });
      } catch (err) {
        return sendJson(res, err.code ? 500 : 400, { error: err.message });
      }
    }

    const launchMatch = urlPath.match(/^\/api\/projects\/([a-z0-9-]+)\/launch$/);
    if (launchMatch && (req.method === 'GET' || req.method === 'POST')) {
      const isStart = req.method === 'POST';
      const guardErr = isStart ? verifyMutationRequest(req) : null;
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      if (!labs.cloud) return sendJson(res, 404, { error: 'Unknown project.' });
      try {
        const launch = isStart
          ? await cloud.launch(launchMatch[1], { deploy: (await readJsonBody(req))?.deploy === true })
          : cloud.launchStatus(launchMatch[1]);
        if (isStart) invalidateFleetCache();
        return launch ? sendJson(res, 200, launch) : sendJson(res, 404, { error: isStart ? 'Unknown project.' : 'Nothing is starting.' });
      } catch (err) {
        return sendJson(res, 502, { error: String(err?.message || err) });
      }
    }

    const deploymentMatch = urlPath.match(/^\/api\/projects\/([a-z0-9-]+)\/deployment$/);
    if (req.method === 'DELETE' && deploymentMatch) {
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      if (!labs.cloud) return sendJson(res, 404, { error: 'Unknown project.' });
      try {
        const found = await cloud.remove(deploymentMatch[1]);
        invalidateFleetCache();
        return found ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'Unknown project.' });
      } catch (err) {
        return sendJson(res, 502, { error: String(err?.message || err) });
      }
    }

    const logoMatch = urlPath.match(/^\/api\/accounts\/logo\/([a-f0-9]{16})$/);
    if (req.method === 'GET' && logoMatch) {
      if (!labs.accounts) return sendJson(res, 404, { error: 'Logo not found.' });
      const client = await resolveDropClient(req);
      const logo = client.detectedDeviceId ? logoStore.readMeta(logoMatch[1]) : null;
      if (!logo) return sendJson(res, 404, { error: 'Logo not found.' });
      const isSvg = logo.type === 'image/svg+xml';
      const headers = {
        'Cache-Control': 'private, max-age=86400',
        ETag: logo.etag,
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        ...(isSvg ? { Vary: 'Accept-Encoding' } : {}),
      };
      if (etagMatches(req, logo.etag)) {
        res.writeHead(304, headers);
        return res.end();
      }
      const enc = isSvg ? pickEncoding(req) : null;
      const body = enc === 'br' && logo.br ? logo.br : enc === 'gzip' && logo.gzip ? logo.gzip : logo.body;
      headers['Content-Type'] = logo.type;
      headers['Content-Length'] = String(body.length);
      if (enc && body !== logo.body) headers['Content-Encoding'] = enc;
      // An SVG opened on its own could run scripts, so it gets no permissions here.
      res.writeHead(200, headers);
      return res.end(body);
    }

    // Costs and logins are personal, so Accounts is limited to the same devices as Drop.
    const accountsMatch = urlPath.match(/^\/api\/accounts(?:\/(import|acc_[a-f0-9]{16}))?$/);
    if (accountsMatch) {
      if (!labs.accounts) return sendJson(res, 404, { error: 'Accounts is turned off.' });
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
        return sendJson(res, 200, { ...view, accounts, logosLoading: logoStore.isLoading(), reminderDevices: pushStore.listSubscriptions().length }, { req, etag: true, cacheControl: 'private, no-cache' });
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

    // Installs and restarts apps, so only for devices that may use the terminal, where they could do the same.
    const updateMatch = urlPath.match(/^\/api\/updates(?:\/([a-z0-9-]{1,32})\/([a-z0-9-]{1,32}))?$/);
    if (updateMatch && req.method === (updateMatch[1] ? 'POST' : 'GET')) {
      const refused = !labs.updates || terminalRefusal(req, allowedTerminals || { devices: [] }, { hosts: hubHosts });
      const [, app, target] = updateMatch;
      try {
        if (!app) return sendJson(res, 200, refused ? { allowed: false } : { allowed: true, ...await updates.status(), setup: await updateSetupLinks() });
        const error = refused ? (labs.updates ? 'This device may not update apps.' : 'Updates is turned off.') : verifyMutationRequest(req);
        if (error) return sendJson(res, 403, { error });
        if (target === 'check') {
          const result = await updates.check(app);
          return result ? sendJson(res, 200, result) : sendJson(res, 404, { error: 'Unknown app.' });
        }
        if (target === 'sources') {
          const data = await updates.sourcesWithStatus(app, { fresh: true });
          return data ? sendJson(res, 200, data) : sendJson(res, 404, { error: 'Unknown app.' });
        }
        const { source = null, noLaunch = false, ifNeeded = false } = (await readJsonBody(req)) || {};
        const started = await updates.start(app, target, source, { noLaunch: noLaunch === true, ifNeeded: ifNeeded === true });
        return sendJson(res, started.status, started.error ? { error: started.error } : { ok: true });
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    if (await handleFiles(req, res)) return;

    if (req.method === 'GET' && urlPath === '/api/terminal') {
      return sendJson(res, 200, { allowed: !terminalRefusal(req, allowedTerminals, { hosts: hubHosts }) });
    }

    const terminalMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/terminal$/);
    if (terminalMatch && (req.method === 'GET' || req.method === 'POST')) {
      const refused = terminalRefusal(req, allowedTerminals, { hosts: hubHosts }) || (req.method === 'POST' && verifyMutationRequest(req));
      if (refused) return sendJson(res, 403, { error: refused });
      const machine = findMachine(terminalMatch[1]);
      if (!machine || !terminals.canShell(machine)) {
        return sendJson(res, 404, { error: 'Terminal is not set up for this machine.' });
      }
      if (req.method === 'GET') {
        const fresh = new URL(req.url || '/', 'http://localhost').searchParams.get('fresh') === '1';
        try {
          if (!await liveTerminals.watch(machine, req, res, { fresh })) sendJson(res, 404, { error: 'The terminal is closed.' });
        } catch (err) {
          console.error(`[terminal] ${machine.id}: ${err?.message || err}`);
          if (!res.headersSent) sendJson(res, 502, { error: `The terminal isn't answering on ${machine.name || machine.id}.` });
        }
        return;
      }
      let body;
      try {
        body = await readJsonBody(req, 512 * 1024);
        if (body?.restart === true) {
          const url = await liveTerminals.restart(machine);
          invalidateFleetCache();
          return sendJson(res, 200, url ? { ok: true, url } : { ok: true });
        }
        await (body?.size ? liveTerminals.resize(machine, body.size) : liveTerminals.type(machine, body?.parts));
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // Unlocking a PC from its screen. Fleet.app only uses lock and hold, since it has the PIN in its own Keychain.
    const lockMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/(lock|hold|unlock\/options|unlock)$/);
    if (lockMatch) {
      const [, id, action] = lockMatch;
      if (req.method !== (action === 'lock' ? 'GET' : 'POST')) return sendJson(res, 405, { error: 'Wrong method.' });
      const guardErr = action === 'lock' ? null : verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      try {
        if (action === 'hold') {
          await unlocker.hold(id);
          return sendJson(res, 200, { ok: true });
        }
        const { detectedDeviceId: deviceId } = await resolveDropClient(req);
        const originInfo = resolveWebAuthnOrigin(req);
        const biometrics = webAuthnStatusForDevice(deviceId, req, originInfo ? await getHubDnsName() : null);
        if (action === 'lock') return sendJson(res, 200, { ...await unlocker.state(id), enrolled: biometrics.enrolled });
        if (!unlocker.has(id)) return sendJson(res, 404, { error: "Fleet isn't set up to unlock this machine." });
        if (!deviceId || !biometrics.enrolled || !originInfo) return sendJson(res, 403, { error: 'Turn on biometric unlock for this device first.' });
        const check = { deviceId, purpose: 'unlock', secretId: id, ...originInfo };
        if (action === 'unlock/options') return sendJson(res, 200, { ok: true, options: webAuthnStore.createAssertionOptions(check) });
        const body = await readJsonBody(req, 16_384);
        webAuthnStore.verifyAssertion({ ...check, assertion: body?.assertion });
        return sendJson(res, 200, { ok: true, ticket: await unlocker.ticket(id) });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    const actionMatch = urlPath.match(/^\/api\/machines\/([a-zA-Z0-9_-]+)\/action$/);
    if (req.method === 'POST' && actionMatch) {
      markClientActivity();
      const guardErr = verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      if (body?.action === 'terminal-open') {
        const refused = terminalRefusal(req, allowedTerminals, { hosts: hubHosts });
        if (refused) return sendJson(res, 403, { error: refused });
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
      markClientActivity();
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

    // An app's remote panel: GET reads it from the app, POST passes on one action. Its answer can hold a pairing
    // code, so it is only sent to whoever opens the panel and is never part of /api/fleet.
    const panelMatch = urlPath.replaceAll('%3A', ':').match(/^\/api\/services\/([a-zA-Z0-9_:-]+)\/panel$/);
    if (panelMatch && (req.method === 'GET' || req.method === 'POST')) {
      markClientActivity();
      const guardErr = req.method === 'POST' && verifyMutationRequest(req);
      if (guardErr) return sendJson(res, 403, { error: guardErr });
      const spec = serviceRegistry.findSpec(panelMatch[1]);
      if (!spec) return sendJson(res, 404, { error: `Unknown service: ${panelMatch[1]}` });
      let action = null;
      if (req.method === 'POST') {
        try {
          action = await readJsonBody(req, 4096);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        if (typeof action?.type !== 'string') return sendJson(res, 400, { error: 'Missing action.' });
      }
      try {
        const answer = await serviceRegistry.remotePanel(spec, action);
        return answer ? sendJson(res, 200, answer) : sendJson(res, 404, { error: `${spec.name} has no remote panel.` });
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    // ---- Drop API (Tailscale-scoped per device) ----
    if (req.method === 'GET' && urlPath === '/api/drop') {
      const { detectedDeviceId, detectedClient } = await resolveDropClient(req);
      const scoped = dropStore.list({ viewerDeviceId: detectedDeviceId });
      const hubDnsName = resolveWebAuthnOrigin(req) ? await getHubDnsName() : null;
      return sendJson(res, 200, {
        ...scoped,
        detectedDeviceId,
        detectedClient,
        webauthn: webAuthnStatusForDevice(detectedDeviceId, req, hubDnsName),
        shrink: shrinker.view(detectedDeviceId),
      }, { req, etag: true, cacheControl: 'private, no-cache' });
    }

    if (req.method === 'GET' && urlPath === '/api/drop/events') {
      const initialClient = await resolveDropClient(req, { forcePeerLookup: true });
      const remoteAddress = req.socket?.remoteAddress || '';
      const forwardedFor = req.headers['x-forwarded-for'] || '';
      const localMacId = localMacDeviceId();
      const hubDnsName = resolveWebAuthnOrigin(req) ? await getHubDnsName() : null;
      const buildEventJson = () => {
        const targets = dropStore.getTargets();
        const detected = detectClientDevice({
          remoteAddress,
          forwardedFor,
          targets,
          localMacId,
          tailscalePeers: initialClient.tailscalePeers,
        });
        const scoped = dropStore.list({ viewerDeviceId: detected.detectedDeviceId });
        return JSON.stringify({
          ...scoped,
          detectedDeviceId: detected.detectedDeviceId,
          detectedClient: detected.detectedClient,
          webauthn: webAuthnStatusForDevice(detected.detectedDeviceId, req, hubDnsName),
          shrink: shrinker.view(detected.detectedDeviceId),
        });
      };
      if (res.writableEnded || req.destroyed) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      const initialJson = buildEventJson();
      let lastHash = crypto.createHash('sha1').update(initialJson).digest('hex');
      res.write(`event: drop\ndata: ${initialJson}\n\n`);
      const unsub = dropStore.subscribe(() => {
        if (res.writableEnded) return;
        const nextJson = buildEventJson();
        const nextHash = crypto.createHash('sha1').update(nextJson).digest('hex');
        if (nextHash === lastHash) return;
        lastHash = nextHash;
        res.write(`event: drop\ndata: ${nextJson}\n\n`);
      });
      const hb = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 25_000);
      hb.unref();
      const dropClient = { res, hb, unsub };
      dropSseClients.add(dropClient);
      req.on('close', () => {
        clearInterval(hb);
        unsub();
        dropSseClients.delete(dropClient);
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
      const hubDnsName = resolveWebAuthnOrigin(req) ? await getHubDnsName() : null;
      return sendJson(res, 200, {
        ok: true,
        deviceId: client.detectedDeviceId,
        ...webAuthnStatusForDevice(client.detectedDeviceId, req, hubDnsName),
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
      if (!fp) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      let origStat;
      try {
        origStat = await fs.promises.stat(fp);
      } catch {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const parsed = new URL(req.url || urlPath, 'http://localhost');
      const wantThumb = parsed.searchParams.get('thumb') === '1';
      let servePath = fp;
      let serveSize = origStat.size;
      let serveMime = item.mimeType || 'application/octet-stream';
      let servedThumb = false;
      if (wantThumb) {
        const thumbPath = await ensureDropThumb(item, fp);
        if (thumbPath) {
          const thumbStat = await fs.promises.stat(thumbPath).catch(() => null);
          if (thumbStat && thumbStat.size > 0) {
            servePath = thumbPath;
            serveSize = thumbStat.size;
            serveMime = 'image/jpeg';
            servedThumb = true;
          }
        }
      }
      const etag = servedThumb ? `"${item.id}-thumb"` : `"${item.id}"`;
      const cacheControl = 'private, max-age=86400, immutable';
      if (etagMatches(req, etag)) {
        res.writeHead(304, {
          ETag: etag,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
        });
        res.end();
        return;
      }
      const wantInline = servedThumb || (parsed.searchParams.get('inline') === '1' && isInlineSafeImage(item.mimeType));
      const disp = wantInline ? 'inline' : 'attachment';
      const safeHeaderName = (item.fileName || 'file.bin').replace(/["\\]/g, '_');
      const baseHeaders = {
        'Content-Type': wantInline ? serveMime : serveMime,
        'Content-Disposition': `${disp}; filename="${safeHeaderName}"; filename*=UTF-8''${encodeURIComponent(item.fileName || 'file.bin')}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': cacheControl,
        ETag: etag,
        'Accept-Ranges': 'bytes',
      };
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const parsedRange = parseByteRange(rangeHeader, serveSize);
        if (parsedRange?.invalid) {
          res.writeHead(416, {
            'Content-Range': `bytes */${serveSize}`,
            'Cache-Control': cacheControl,
            ETag: etag,
          });
          res.end();
          return;
        }
        if (parsedRange) {
          const { start, end } = parsedRange;
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${serveSize}`,
            'Content-Length': String(end - start + 1),
          });
          const stream = fs.createReadStream(servePath, { start, end });
          stream.on('error', () => { if (!res.writableEnded) res.end(); });
          stream.pipe(res);
          return;
        }
      }
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': String(serveSize),
      });
      const stream = fs.createReadStream(servePath);
      stream.on('error', () => { if (!res.writableEnded) res.end(); });
      stream.pipe(res);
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
  const servers = [];
  const listen = (host) => new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(PORT, host, () => {
      console.log(`[fleet-dashboard] Listening on http://${host}:${PORT}`);
      servers.push(srv);
      resolve();
    });
  });
  await listen('127.0.0.1');
  const tailscaleListener = LOCAL_ONLY ? null : await listenOnTailscale({ getIp: getTailscaleIp, listen });

  servers.push(...(await startScreenProxies(config.machines, unlocker)).values());

  // Warm initial sample & keep ring buffer alive with adaptive background polling
  void getFleetCached(true).catch(() => {});
  scheduleNextPoll();

  const dropSweepTimer = setInterval(() => {
    dropStore.sweepExpired({ checkBlobs: true });
  }, 5 * 60_000);
  dropSweepTimer.unref();

  startAccountReminders();

  const tailscale = serviceRegistry.specs.find((s) => s.adapter === 'tailscale');
  if (tailscale) {
    const remindLogins = async () => {
      const { list } = await getTailscalePeers();
      await loginReminders.send((message) => pushStore.notifyAll({ ...message, url: `/#/service/${tailscale.id}`, tag: 'tailscale-logins' }), list);
    };
    const check = () => remindLogins().catch((err) => console.error('[tailscale] Reminder failed:', err.message));
    void check();
    setInterval(check, 15 * 60_000).unref();
  }
  cloud.start();
  screenFirewall?.start();
  screenShare?.start();

  const shutdown = () => {
    bgStopped = true;
    if (bgTimer) {
      clearTimeout(bgTimer);
      bgTimer = null;
    }
    clearInterval(dropSweepTimer);
    tailscaleListener?.stop();
    for (const client of [...fleetSseClients]) {
      clearInterval(client.hb);
      if (!client.res.writableEnded) client.res.end();
      fleetSseClients.delete(client);
    }
    for (const client of [...dropSseClients]) {
      clearInterval(client.hb);
      client.unsub();
      if (!client.res.writableEnded) client.res.end();
      dropSseClients.delete(client);
    }
    dropStore.clearAllSecretTimers();
    liveTerminals.close();
    terminals.close();
    shrinker.close();
    stopAccountReminders();
    cloud.stop();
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
