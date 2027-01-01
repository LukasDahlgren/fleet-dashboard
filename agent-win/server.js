'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { createWslMonitor } = require('./wsl.js');
const { readAccessMode, setAccessMode } = require('./lumex-access.js');
const { createLumexControl, summarize } = require('./lumex-control.js');
const { createAgentFiles, createAgentGuard } = require('./files.js');
const { createLock } = require('./lock.js');
const { readLocalAi, unloadLocalAi } = require('./local-ai.js');
const { createAgentTerminal } = require('./terminal.js');
const { installOrUpdateWindows } = require('./tailremote.js');

const AGENT_VERSION = 12;
const PORT = Number(process.env.PC_DASH_PORT || 8787);
const LOCAL_ONLY = process.argv.includes('--local');
const STATIC_DIR = __dirname;
function resolveEnergyScript() {
  if (process.env.FLEET_ENERGY_SCRIPT) return process.env.FLEET_ENERGY_SCRIPT;
  const owned = path.join(__dirname, 'energy-mode.ps1');
  if (fs.existsSync(owned)) return owned;
  // Keep this PC working when the script is already in the old location.
  const legacy = path.join(os.homedir(), 'Scripts', 'energy-mode.ps1');
  return fs.existsSync(legacy) ? legacy : owned;
}
const ENERGY_SCRIPT = resolveEnergyScript();
const LUMEX_LOG = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'lumex',
  'diagnostics',
  'app.log'
);
const LUMEX_PUBLIC_URL = process.env.LUMEX_PUBLIC_URL || '';
const LUMEX_BROWSER_PORT = 47102;

const wsl = createWslMonitor();
const handleFiles = createAgentFiles();
const refuse = createAgentGuard();
const terminal = createAgentTerminal();
const lumexControl = createLumexControl({ isRunning: isLumexProcessRunning });
const lock = createLock({ run });

const CACHE_TTL_MS = 2500;
const APPS_CACHE_TTL_MS = 60_000;
const BG_ACTIVE_WINDOW_MS = 60_000;
let statusCache = { at: 0, data: null };
let inFlightStatus = null;
let lumexStreamCache = { mtimeMs: -1, size: -1, value: null };
let appsCache = { at: 0, apps: null };
let inFlightApps = null;
const staticCache = new Map(); // fullPath -> { mtimeMs, size, content, contentType, cacheControl }
let lastClientPollAt = Date.now();
let modeBusy = false;
let modeTarget = null;
let lumexBusy = false;
let lumexTransition = null; // 'starting' | 'closing' | null
let prevNet = null; // { at, rx, tx }

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function run(cmd, args, timeout = 8000, env = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

function isTcpPortOpen(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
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

function resolveLumexExe() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates = [
    path.join(localAppData, 'Programs', 'Lumex', 'Lumex.exe'),
    path.join(localAppData, 'Programs', 'lumex', 'Lumex.exe'),
    path.join(programFiles, 'Lumex', 'Lumex.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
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
    console.log('[pc-dashboard] Waiting for Tailscale IPv4...');
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function queryGpu() {
  const res = await run(
    'nvidia-smi',
    [
      '--query-gpu=name,pstate,power.draw,power.limit,power.default_limit,clocks.current.graphics,clocks.current.memory,utilization.gpu,utilization.memory,utilization.encoder,utilization.decoder,temperature.gpu,fan.speed,memory.used,memory.total',
      '--format=csv,noheader,nounits',
    ],
    4000
  );
  if (!res.ok || !res.stdout.trim()) return null;
  const p = res.stdout.trim().split(/\r?\n/)[0].split(',').map((s) => s.trim());
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    name: p[0],
    pstate: p[1],
    powerW: Math.round(num(p[2]) * 10) / 10,
    limitW: Math.round(num(p[3])),
    defaultLimitW: Math.round(num(p[4])),
    coreMHz: Math.round(num(p[5])),
    memMHz: Math.round(num(p[6])),
    utilPct: Math.round(num(p[7])),
    memUtilPct: Math.round(num(p[8])),
    encPct: Math.round(num(p[9])),
    decPct: Math.round(num(p[10])),
    tempC: Math.round(num(p[11])),
    fanPct: Math.round(num(p[12])),
    memUsedMiB: Math.round(num(p[13])),
    memTotalMiB: Math.round(num(p[14])),
  };
}

async function readLatestLumexStream() {
  try {
    const st = await fs.promises.stat(LUMEX_LOG);
    if (st.mtimeMs === lumexStreamCache.mtimeMs && st.size === lumexStreamCache.size) {
      return lumexStreamCache.value;
    }
    const readBytes = Math.min(st.size, 24576);
    const buf = Buffer.alloc(readBytes);
    if (readBytes > 0) {
      const fh = await fs.promises.open(LUMEX_LOG, 'r');
      try {
        await fh.read(buf, 0, readBytes, st.size - readBytes);
      } finally {
        await fh.close();
      }
    }
    const lines = buf.toString('utf8').split(/\r?\n/).reverse();
    let value = null;
    for (const line of lines) {
      if (line.includes('[Web HLS] pipeline-start')) {
        const tsMatch = line.match(/^(\S+)\s+/);
        const variantMatch = line.match(/variant=(\S+)/);
        const encMatch = line.match(/encoder=(\S+)/);
        const movieMatch = line.match(/movie=(\S+)/);
        const isCopy = encMatch && encMatch[1] === 'copy';
        value = {
          at: tsMatch ? tsMatch[1] : null,
          mode: isCopy ? 'Direct Play' : `Transcode (${encMatch ? encMatch[1] : 'gpu'})`,
          variant: variantMatch ? variantMatch[1] : null,
          movieId: movieMatch ? movieMatch[1] : null,
        };
        break;
      }
    }
    lumexStreamCache = { mtimeMs: st.mtimeMs, size: st.size, value };
    return value;
  } catch {
    lumexStreamCache = { mtimeMs: -1, size: -1, value: null };
    return null;
  }
}

async function querySystem() {
  const statusScript = path.join(STATIC_DIR, 'status.ps1');
  const res = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', statusScript], 12000);
  if (!res.ok || !res.stdout.trim()) {
    console.error('[pc-dashboard] querySystem failed:', res.err && res.err.message, res.stderr.trim());
    return null;
  }
  try {
    return JSON.parse(res.stdout.trim());
  } catch (e) {
    console.error('[pc-dashboard] querySystem JSON error:', e.message);
    return null;
  }
}

function detectMode(gpu, sys) {
  const isPowerSaver = sys && sys.planGuid === 'a1841308-3541-4fab-bc81-f71556f20b4a';
  const isBalanced = sys && sys.planGuid === '381b4222-f694-41f0-9685-ff5bb260df2e';
  const isGpuCapped = gpu && gpu.limitW <= 105;
  const isGpuFull = gpu && gpu.limitW >= 200;
  if (isPowerSaver && isGpuCapped) return 'RemoteLow';
  if (isPowerSaver && isGpuFull) return 'RemoteHigh';
  if (isBalanced && isGpuFull) return 'Normal';
  return 'Mixed';
}

function estimateWallWatts(gpu, sys, mode) {
  const gpuW = gpu ? gpu.powerW : 15;
  const cpuPct = sys ? sys.cpuPct : 5;
  const cpuW = 6 + (cpuPct / 100) * 59;
  const fixedDcW = 26.8;
  const dcTotal = gpuW + cpuW + fixedDcW;
  const eff = Math.min(0.88, Math.max(0.76, 0.74 + dcTotal / 1800));
  const pcWallW = dcTotal / eff;
  const isRemote = mode === 'RemoteLow' || mode === 'RemoteHigh';
  const monitorW = isRemote || (sys && sys.locked) ? 0.5 : 65;
  return {
    pcWallW: Math.round(pcWallW),
    monitorW: Math.round(monitorW * 10) / 10,
    totalWallW: Math.round(pcWallW + monitorW),
    dcTotalW: Math.round(dcTotal),
    effPct: Math.round(eff * 100),
  };
}

async function collectStatus({ fresh = false } = {}) {
  const [gpu, sys, portListening, lastStream, wslStatus, accessMode, sharing, localAi] = await Promise.all([
    queryGpu(),
    querySystem(),
    isTcpPortOpen('127.0.0.1', LUMEX_BROWSER_PORT),
    readLatestLumexStream(),
    fresh ? wsl.refresh() : wsl.current(),
    readAccessMode(),
    lumexControl.sharing(),
    readLocalAi(),
  ]);
  const now = Date.now();
  let rxKBs = 0;
  let txKBs = 0;
  if (sys && typeof sys.rxBytes === 'number') {
    if (prevNet && now > prevNet.at && sys.rxBytes >= prevNet.rx && sys.txBytes >= prevNet.tx) {
      const dt = (now - prevNet.at) / 1000;
      rxKBs = Math.round(((sys.rxBytes - prevNet.rx) / dt) / 1024);
      txKBs = Math.round(((sys.txBytes - prevNet.tx) / dt) / 1024);
    }
    prevNet = { at: now, rx: sys.rxBytes, tx: sys.txBytes };
  }

  const mode = detectMode(gpu, sys);
  const est = estimateWallWatts(gpu, sys, mode);
  const hostInfo = sys && sys.lumexHost ? sys.lumexHost : {};
  const appRunning = Boolean(hostInfo.appRunning);
  const caddyRunning = Boolean(hostInfo.caddyRunning);
  const gatewayRunning = Boolean(hostInfo.gatewayRunning);
  const browserListening = Boolean(portListening || hostInfo.browserListening);

  return {
    agentVersion: AGENT_VERSION,
    ts: new Date(now).toISOString(),
    hostname: os.hostname(),
    mode,
    modeBusy,
    modeTarget,
    energyModes: fs.existsSync(ENERGY_SCRIPT),
    lumexBusy,
    lumexTransition,
    est,
    gpu,
    sys: sys
      ? {
          planName: sys.planName,
          locked: sys.locked,
          cpuPct: sys.cpuPct,
          ramUsedGb: sys.ramUsedGb,
          ramTotalGb: sys.ramTotalGb,
          uptimeSec: sys.uptimeSec,
          diskFreeGb: sys.diskFreeGb,
          diskTotalGb: sys.diskTotalGb,
          hz: sys.hz,
          rxKBs,
          txKBs,
          services: sys.services,
          bloatRunning: sys.bloatRunning,
          bloatTotal: sys.bloatTotal,
          topProcs: sys.topProcs,
          processes: Array.isArray(sys.processes) ? sys.processes : null,
        }
      : null,
    lumex: {
      appRunning,
      caddyRunning,
      gatewayRunning,
      browserListening,
      browserReady: caddyRunning && gatewayRunning && browserListening,
      accessMode,
      sharing: summarize(sharing), // null when Lumex is closed or too old to say
      publicUrl: LUMEX_PUBLIC_URL || null,
      lastStream,
    },
    wsl: wslStatus,
    localAi, // null when it doesn't answer
  };
}

function triggerRefresh(forceNew = false) {
  if (inFlightStatus) {
    if (!forceNew) return inFlightStatus;
    // Wait for any stale pre-action poll to settle, then collect a brand-new snapshot.
    const prev = inFlightStatus;
    const next = prev.catch(() => null).then(() => collectStatus({ fresh: true })).then((data) => {
      statusCache = { at: Date.now(), data };
      return data;
    });
    inFlightStatus = next;
    next.finally(() => {
      if (inFlightStatus === next) inFlightStatus = null;
    });
    return next;
  }
  const runPromise = collectStatus({ fresh: forceNew })
    .then((data) => {
      statusCache = { at: Date.now(), data };
      return data;
    });
  inFlightStatus = runPromise;
  runPromise.finally(() => {
    if (inFlightStatus === runPromise) inFlightStatus = null;
  });
  return runPromise;
}

async function getStatusFast(forceFresh = false) {
  lastClientPollAt = Date.now();
  if (forceFresh || !statusCache.data) {
    return triggerRefresh(forceFresh);
  }
  if (Date.now() - statusCache.at >= CACHE_TTL_MS) {
    // Stale-while-revalidate: serve latest immediately, refresh in background
    void triggerRefresh(false);
  }
  return statusCache.data;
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

async function serveStatic(res, fileName) {
  const ext = path.extname(fileName);
  const full = path.join(STATIC_DIR, fileName);
  try {
    const st = await fs.promises.stat(full);
    let entry = staticCache.get(full);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
      const content = await fs.promises.readFile(full);
      entry = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        content,
        contentType: CONTENT_TYPES[ext] || 'application/octet-stream',
        cacheControl: ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      };
      staticCache.set(full, entry);
    }
    res.writeHead(200, {
      'Content-Type': entry.contentType,
      'Content-Length': String(entry.content.length),
      'Cache-Control': entry.cacheControl,
    });
    res.end(entry.content);
  } catch {
    staticCache.delete(full);
    res.writeHead(404);
    res.end('Not found');
  }
}

async function startLumexBrowserShare() {
  const exe = resolveLumexExe();
  if (!exe) {
    return { ok: false, error: 'Lumex.exe not found on this PC.' };
  }

  // Ensure Caddy + Gateway services are running (already Automatic, best-effort start if stopped)
  const svcRes = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      "foreach ($s in 'LumexWebShareCaddy','LumexWebShareGateway') { $svc = Get-Service -Name $s -ErrorAction SilentlyContinue; if ($svc -and $svc.Status -ne 'Running') { Start-Service -Name $s } }",
    ],
    10_000
  );
  if (!svcRes.ok) {
    return { ok: false, error: svcRes.stderr.trim() || 'Could not start Lumex Web Share services.' };
  }

  // Launch Lumex.exe --browser-share (starts hidden in tray if closed, or enables browser share via second-instance if already running)
  const child = spawn(exe, ['--browser-share'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await isTcpPortOpen('127.0.0.1', LUMEX_BROWSER_PORT, 500)) {
      await triggerRefresh(true);
      return { ok: true, browserReady: true, message: 'Lumex browser sharing is live.' };
    }
    await new Promise((r) => setTimeout(r, 700));
  }

  await triggerRefresh(true);
  return { ok: false, error: 'Lumex started, but browser host (:47102) did not become ready within 20 s.' };
}

async function changeLumexAccess(mode) {
  const exe = resolveLumexExe();
  if (!exe) return { ok: false, error: 'Lumex.exe not found on this PC.' };
  if (!(await isLumexProcessRunning())) return { ok: false, error: 'Start Lumex first.' };
  let host = '';
  try { host = LUMEX_PUBLIC_URL ? new URL(LUMEX_PUBLIC_URL).hostname : ''; } catch { host = ''; }
  return setAccessMode(mode, {
    host,
    askLumex: (value) => spawn(exe, [`--browser-access=${value}`], { detached: true, stdio: 'ignore', windowsHide: true }).unref(),
  });
}

async function isLumexProcessRunning() {
  const r = await run(
    'powershell.exe',
    ['-NoProfile', '-Command', "if (Get-Process -Name Lumex -ErrorAction SilentlyContinue) { '1' } else { '0' }"],
    3000
  );
  return r.ok && r.stdout.trim() === '1';
}

async function stopLumexBrowserShare() {
  const exe = resolveLumexExe();
  if (!exe) {
    return { ok: false, error: 'Lumex.exe not found on this PC.' };
  }
  const child = spawn(exe, ['--quit'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 15_000;
  let portClosed = false;
  while (Date.now() < deadline) {
    const open = await isTcpPortOpen('127.0.0.1', LUMEX_BROWSER_PORT, 400);
    if (!open) {
      portClosed = true;
      const stillRunning = await isLumexProcessRunning();
      if (!stillRunning) {
        await triggerRefresh(true);
        return { ok: true, browserReady: false, appRunning: false, message: 'Lumex closed.' };
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  await triggerRefresh(true);
  if (portClosed) {
    return { ok: true, browserReady: false, message: 'Lumex host stopped.' };
  }
  return { ok: false, error: 'Timed out waiting for Lumex to close.' };
}

/* App shortcuts. Requests carry the id of a Start menu shortcut, which must be in the list scanned here. */
async function listApps({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && appsCache.apps && now - appsCache.at < APPS_CACHE_TTL_MS) {
    return appsCache.apps;
  }
  if (!fresh && inFlightApps) {
    return inFlightApps;
  }
  const job = (async () => {
    const res = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(STATIC_DIR, 'apps.ps1')], 15_000);
    try {
      const apps = JSON.parse(res.stdout.trim()).apps;
      appsCache = { at: Date.now(), apps };
      return apps;
    } catch {
      throw new Error('Could not list the apps on this PC.');
    }
  })();
  inFlightApps = job;
  job.finally(() => {
    if (inFlightApps === job) inFlightApps = null;
  });
  return job;
}

/** Counts the app's processes. With close = true it also closes their windows the way the X button does. */
async function appProcesses(app, close = false) {
  const script = [
    '$found = @(Get-Process | Where-Object { $_.ProcessName -eq $env:FLEET_APP })',
    '$asked = 0',
    close ? 'foreach ($p in $found) { if ($p.CloseMainWindow()) { $asked++ } }' : '',
    "'{0} {1}' -f $found.Count, $asked",
  ].filter(Boolean).join('; ');
  const res = await run('powershell.exe', ['-NoProfile', '-Command', script], 8000, { FLEET_APP: app.process });
  const match = res.stdout.trim().match(/^(\d+) (\d+)$/);
  if (!match) throw new Error(`Could not check ${app.name}.`);
  return { count: Number(match[1]), asked: Number(match[2]) };
}

async function waitForApp(app, running, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    if ((await appProcesses(app)).count > 0 === running) return true;
  }
  return false;
}

async function openApp(app) {
  // Through Explorer, so the app starts as a normal user program even though this agent runs elevated.
  spawn('explorer.exe', [app.id], { detached: true, stdio: 'ignore' }).unref();
  const started = await waitForApp(app, true);
  return { ok: true, message: started ? `Opened ${app.name}.` : `Asked ${app.name} to open. It hasn't started yet.` };
}

async function closeApp(app) {
  const { count, asked } = await appProcesses(app, true);
  if (!count) return { ok: true, message: `${app.name} isn't running.` };
  if (!asked) return { ok: false, error: `${app.name} has no open window to close. It may be in the tray.` };
  const closed = await waitForApp(app, false);
  return { ok: true, message: closed ? `Closed ${app.name}.` : `${app.name} is still running. It may be in the tray or asking you something.` };
}

async function start() {
  const host = await waitForBindHost();

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    // First, because it makes the same checks and tells the Hub that a refusal is about files.
    if (await handleFiles(req, res)) return;
    const refused = refuse(req);
    if (refused) {
      req.resume();
      return sendJson(res, 403, { error: refused });
    }

    // A shell on this PC. refuse() already limited callers to this PC and files.json.
    if (await terminal.handle(req, res)) return;

    if (req.method === 'GET' && urlPath === '/') return serveStatic(res, 'index.html');
    if (req.method === 'GET' && urlPath === '/manifest.json') return serveStatic(res, 'manifest.json');
    if (req.method === 'GET' && urlPath === '/icon.svg') return serveStatic(res, 'icon.svg');

    if (req.method === 'GET' && urlPath === '/api/status') {
      try {
        const fresh = (req.url || '').includes('fresh=1');
        const data = await getStatusFast(fresh);
        return sendJson(res, 200, data);
      } catch (err) {
        return sendJson(res, 500, { error: String(err.message || err) });
      }
    }

    // The Hub renews the hold while someone it unlocked the PC for is watching; see lock.js.
    if (req.method === 'GET' && urlPath === '/api/lock') return sendJson(res, 200, await lock.state());
    if (req.method === 'POST' && urlPath === '/api/lock') {
      const guard = req.headers['x-fleet-action'] === '1' ? verifyMutation(req) : 'Missing X-Fleet-Action header.';
      if (guard) return sendJson(res, 403, { error: guard });
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      if (body?.action !== 'hold') return sendJson(res, 400, { error: 'Action must be "hold".' });
      lock.hold();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && urlPath === '/api/mode') {
      const guard = verifyMutation(req);
      if (guard) return sendJson(res, 403, { error: guard });
      if (!fs.existsSync(ENERGY_SCRIPT)) return sendJson(res, 409, { error: 'Energy modes are not configured on this PC.' });
      if (modeBusy) return sendJson(res, 409, { error: 'Mode switch already in progress.' });

      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      const rawTarget = String((body && body.mode) || '');
      const target = rawTarget === 'Remote' ? 'RemoteLow' : rawTarget;
      if (!['RemoteLow', 'RemoteHigh', 'Normal'].includes(target)) {
        return sendJson(res, 400, { error: 'Mode must be RemoteLow, RemoteHigh, or Normal.' });
      }

      modeBusy = true;
      modeTarget = target;
      try {
        const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ENERGY_SCRIPT];
        if (target === 'RemoteLow') {
          args.push('-Mode', 'Remote', '-Low', '-MonitorOff', '-StopBloatServices');
        } else if (target === 'RemoteHigh') {
          args.push('-Mode', 'Remote', '-High', '-MonitorOff', '-StopBloatServices');
        } else {
          args.push('-Mode', 'Normal');
        }
        const r = await run('powershell.exe', args, 30_000);
        modeBusy = false;
        modeTarget = null;
        await triggerRefresh(true);
        if (!r.ok) {
          return sendJson(res, 500, { error: r.stderr.trim() || 'energy-mode.ps1 failed.' });
        }
        const label = target === 'RemoteLow' ? 'Remote -Low' : target === 'RemoteHigh' ? 'Remote -High' : 'Normal';
        return sendJson(res, 200, { ok: true, mode: target, message: `${label} active.` });
      } finally {
        modeBusy = false;
        modeTarget = null;
      }
    }

    if (req.method === 'POST' && urlPath === '/api/lumex') {
      const guard = verifyMutation(req);
      if (guard) return sendJson(res, 403, { error: guard });
      if (lumexBusy) return sendJson(res, 409, { error: 'Lumex action already in progress.' });

      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      const action = String((body && body.action) || '');
      if (!['start-browser', 'stop-browser', 'set-access'].includes(action)) {
        return sendJson(res, 400, { error: 'Action must be start-browser, stop-browser or set-access.' });
      }

      lumexBusy = true;
      lumexTransition = action === 'start-browser' ? 'starting' : action === 'stop-browser' ? 'closing' : null;
      try {
        const result = action === 'start-browser' ? await startLumexBrowserShare()
          : action === 'stop-browser' ? await stopLumexBrowserShare()
          : await changeLumexAccess(String(body.mode || ''));
        lumexBusy = false;
        lumexTransition = null;
        await triggerRefresh(true);
        return sendJson(res, result.ok ? 200 : 500, result);
      } finally {
        lumexBusy = false;
        lumexTransition = null;
      }
    }

    // Lumex's own remote controls. Lumex checks each action; see lumex-control.js.
    if (req.method === 'GET' && urlPath === '/api/lumex/panel') return sendJson(res, 200, await lumexControl.read());
    if (req.method === 'POST' && urlPath === '/api/lumex/panel') {
      const guard = req.headers['x-fleet-action'] === '1' ? verifyMutation(req) : 'Missing X-Fleet-Action header.';
      if (guard) return sendJson(res, 403, { error: guard });
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      const result = await lumexControl.act(body);
      void triggerRefresh(true);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && urlPath === '/api/local-ai/unload') {
      const guard = req.headers['x-fleet-action'] === '1' ? verifyMutation(req) : 'Missing X-Fleet-Action header.';
      if (guard) return sendJson(res, 403, { error: guard });
      const result = await unloadLocalAi();
      await triggerRefresh(true);
      return sendJson(res, result.ok ? 200 : 409, result);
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
        if (!app) {
          app = (await listApps({ fresh: true })).find((a) => a.id === body.id);
        }
        if (!app) return sendJson(res, 404, { error: 'That app is no longer installed.' });
        const result = body.action === 'open' ? await openApp(app) : await closeApp(app);
        await triggerRefresh(true);
        return sendJson(res, result.ok ? 200 : 409, result);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/wsl') {
      const guard = verifyMutation(req);
      if (guard) return sendJson(res, 403, { error: guard });
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      try {
        const result = body?.container === undefined
          ? (body?.action === 'start' ? await wsl.start() : { ok: false, error: 'Action must be "start".' })
          : await wsl.container(String(body.container), String(body.action || ''));
        await triggerRefresh(true);
        return sendJson(res, result.ok ? 200 : 409, result);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/screen') {
      const guard = req.headers['x-fleet-action'] === '1' ? verifyMutation(req) : 'Missing X-Fleet-Action header.';
      if (guard) return sendJson(res, 403, { error: guard });
      try { await readJsonBody(req); } catch { return sendJson(res, 400, { error: 'Invalid JSON body.' }); }
      try {
        const result = await installOrUpdateWindows();
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 502, { error: String(err.message || err) });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/power') {
      const guard = verifyMutation(req);
      if (guard) return sendJson(res, 403, { error: guard });
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      if (!body || (body.action !== 'shutdown' && body.action !== 'restart')) {
        return sendJson(res, 400, { error: 'Action must be "shutdown" or "restart".' });
      }
      const isRestart = body.action === 'restart';
      const args = [isRestart ? '/r' : '/s', '/t', '5', '/c', isRestart ? 'Fleet Dashboard restart' : 'Fleet Dashboard shutdown'];
      const child = spawn('shutdown.exe', args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return sendJson(res, 200, { ok: true, message: isRestart ? 'PC restarting in 5 s...' : 'PC shutting down in 5 s...' });
    }

    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(PORT, host, () => {
    console.log(`[pc-dashboard] Agent v${AGENT_VERSION} listening on http://${host}:${PORT}`);
  });

  // Warm initial cache immediately, then refresh only while clients are actively polling
  void triggerRefresh();
  const bg = setInterval(() => {
    if (Date.now() - lastClientPollAt <= BG_ACTIVE_WINDOW_MS) {
      void triggerRefresh();
    }
  }, 4000);
  bg.unref();
}

start();
