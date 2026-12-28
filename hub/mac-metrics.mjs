import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import { aggregateProcesses, topUnpinned } from './processes.mjs';
import { bundleOf } from './apps.mjs';

function run(cmd, args = [], timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

let prevNet = null;
let prevCpu = null;
let staticHardware = null;
let inFlightStaticHardware = null;
let caffeinateChild = null;

async function getStaticHardware() {
  if (staticHardware) return staticHardware;
  if (!inFlightStaticHardware) {
    inFlightStaticHardware = Promise.all([
      run('sysctl', ['-n', 'machdep.cpu.brand_string']),
      run('sysctl', ['-n', 'hw.model']),
      run('scutil', ['--get', 'ComputerName']),
    ])
      .then(([brandRes, modelRes, compNameRes]) => {
        staticHardware = {
          chip: brandRes.ok && brandRes.stdout.trim() ? brandRes.stdout.trim() : os.cpus()[0]?.model || 'Apple Silicon',
          modelId: modelRes.ok ? modelRes.stdout.trim() : '',
          computerName: compNameRes.ok && compNameRes.stdout.trim() ? compNameRes.stdout.trim() : os.hostname(),
          cores: os.cpus().length,
          ramTotalGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
        };
        return staticHardware;
      })
      .finally(() => {
        inFlightStaticHardware = null;
      });
  }
  return inFlightStaticHardware;
}

function sampleCpuPercent() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  const now = { idle, total };
  if (!prevCpu) {
    prevCpu = now;
    const load1 = os.loadavg()[0];
    return Math.min(100, Math.max(0, Math.round((load1 / Math.max(1, cpus.length)) * 100)));
  }
  const dTotal = now.total - prevCpu.total;
  const dIdle = now.idle - prevCpu.idle;
  prevCpu = now;
  if (dTotal <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round(((dTotal - dIdle) / dTotal) * 100)));
}

const RE_VM_PAGE_SIZE = /page size of (\d+) bytes/;
const RE_VM_ACTIVE = /Pages active:\s+(\d+)/;
const RE_VM_WIRED = /Pages wired down:\s+(\d+)/;
const RE_VM_COMPRESSED = /Pages occupied by compressor:\s+(\d+)/;
const RE_SWAP_USED = /used\s*=\s*([\d.]+)M/i;
const RE_MEM_FREE_PCT = /System-wide memory free percentage:\s*(\d+)%/i;

function createTtlCache(ttlMs, fetcher) {
  let value;
  let at = 0;
  let inFlight = null;
  return () => {
    const now = Date.now();
    if (at > 0 && now - at < ttlMs) return Promise.resolve(value);
    if (!inFlight) {
      inFlight = fetcher()
        .then((res) => {
          value = res;
          at = Date.now();
          return res;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
}

const getMemoryPressureCached = createTtlCache(15_000, async () => {
  const pressRes = await run('memory_pressure', ['-Q']);
  let pressurePct = null;
  let pressureLevel = 'Normal';
  if (pressRes.ok) {
    const m = pressRes.stdout.match(RE_MEM_FREE_PCT);
    if (m) {
      const freePct = Number(m[1]);
      pressurePct = Math.max(0, Math.min(100, 100 - freePct));
      if (freePct <= 15) pressureLevel = 'Critical';
      else if (freePct <= 30) pressureLevel = 'Warn';
    }
  }
  return { pressurePct, pressureLevel };
});

const getSwapUsageCached = createTtlCache(15_000, async () => {
  const swapRes = await run('sysctl', ['-n', 'vm.swapusage']);
  let swapUsedMb = 0;
  if (swapRes.ok) {
    const m = swapRes.stdout.match(RE_SWAP_USED);
    if (m) swapUsedMb = Math.round(Number(m[1]));
  }
  return swapUsedMb;
});

async function getMemoryStats() {
  const [vmRes, swapUsedMb, pressure] = await Promise.all([
    run('vm_stat'),
    getSwapUsageCached(),
    getMemoryPressureCached(),
  ]);

  const totalBytes = os.totalmem();
  let usedBytes = totalBytes - os.freemem();

  if (vmRes.ok) {
    const pageMatch = vmRes.stdout.match(RE_VM_PAGE_SIZE);
    const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
    const activeMatch = vmRes.stdout.match(RE_VM_ACTIVE);
    const wiredMatch = vmRes.stdout.match(RE_VM_WIRED);
    const compressedMatch = vmRes.stdout.match(RE_VM_COMPRESSED);
    // Activity Monitor-style used memory: anonymous/active + wired + compressed
    const active = activeMatch ? Number(activeMatch[1]) : 0;
    const wired = wiredMatch ? Number(wiredMatch[1]) : 0;
    const compressed = compressedMatch ? Number(compressedMatch[1]) : 0;
    const computed = (active + wired + compressed) * pageSize;
    if (computed > 0 && computed <= totalBytes) {
      usedBytes = computed;
    }
  }

  return {
    ramUsedGb: Math.round((usedBytes / 1024 ** 3) * 10) / 10,
    ramTotalGb: Math.round((totalBytes / 1024 ** 3) * 10) / 10,
    swapUsedGb: Math.round((swapUsedMb / 1024) * 100) / 100,
    pressurePct: pressure.pressurePct,
    pressureLevel: pressure.pressureLevel,
  };
}

const getDiskStats = createTtlCache(60_000, async () => {
  const res = await run('df', ['-k', '/System/Volumes/Data']);
  const fallback = res.ok ? res : await run('df', ['-k', '/']);
  if (!fallback.ok) return { diskFreeGb: 0, diskTotalGb: 0, diskUsedPct: 0 };
  const lines = fallback.stdout.trim().split(/\r?\n/);
  const parts = lines[lines.length - 1]?.trim().split(/\s+/) || [];
  const totalKb = Number(parts[1] || 0);
  const availKb = Number(parts[3] || 0);
  const totalGb = Math.round((totalKb * 1024) / 1e9); // decimal GB (matches macOS Finder/APFS)
  const freeGb = Math.round(((availKb * 1024) / 1e9) * 10) / 10;
  const usedPct = totalKb > 0 ? Math.round(((totalKb - availKb) / totalKb) * 100) : 0;
  return { diskFreeGb: freeGb, diskTotalGb: totalGb, diskUsedPct: usedPct };
});

const getBatteryStats = createTtlCache(20_000, async () => {
  const res = await run('pmset', ['-g', 'batt']);
  if (!res.ok) return null;
  const out = res.stdout;
  const onAc = /AC Power/i.test(out);
  const pctMatch = out.match(/(\d+)%/);
  if (!pctMatch) {
    return { present: false, onAc, pct: null, state: onAc ? 'AC Power' : 'Unknown' };
  }
  const pct = Number(pctMatch[1]);
  let state = 'Idle';
  if (/discharging/i.test(out)) state = 'Discharging';
  else if (/charging;/i.test(out)) state = 'Charging';
  else if (/charged/i.test(out)) state = 'Charged';
  else if (/not charging/i.test(out)) state = 'On AC (Held)';
  else if (/finishing charge/i.test(out)) state = 'Finishing Charge';
  return { present: true, onAc, pct, state };
});

const getGpuPercent = createTtlCache(5_000, async () => {
  const res = await run('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']);
  if (!res.ok) return null;
  const m = res.stdout.match(/"Device Utilization %"\s*=\s*(\d+)/)
    || res.stdout.match(/"Renderer Utilization %"\s*=\s*(\d+)/);
  if (!m) return null;
  return Math.min(100, Math.max(0, Number(m[1])));
});

const getThermalState = createTtlCache(20_000, async () => {
  const res = await run('pmset', ['-g', 'therm']);
  if (!res.ok) return 'Nominal';
  const speedMatch = res.stdout.match(/CPU_Speed_Limit\s*=\s*(\d+)/);
  if (speedMatch) {
    const limit = Number(speedMatch[1]);
    if (limit < 70) return 'Throttled';
    if (limit < 100) return 'Warm';
  }
  return 'Nominal';
});

async function getNetworkRates() {
  const res = await run('netstat', ['-ibn']);
  if (!res.ok) return { rxKBs: 0, txKBs: 0 };
  let rx = 0;
  let tx = 0;
  const seen = new Set();
  for (const line of res.stdout.split(/\r?\n/).slice(1)) {
    const p = line.trim().split(/\s+/);
    if (p.length < 10) continue;
    const name = p[0];
    if (!/^en\d+$/.test(name)) continue;
    if (!p[2].startsWith('<Link#')) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    // Link row with MAC has 11 cols (ibytes=6, obytes=9); without MAC has 10 cols (ibytes=5, obytes=8)
    const hasMac = p.length >= 11;
    const ibytes = Number(hasMac ? p[6] : p[5]);
    const obytes = Number(hasMac ? p[9] : p[8]);
    if (Number.isFinite(ibytes)) rx += ibytes;
    if (Number.isFinite(obytes)) tx += obytes;
  }
  const now = Date.now();
  let rxKBs = 0;
  let txKBs = 0;
  if (prevNet && now > prevNet.at && rx >= prevNet.rx && tx >= prevNet.tx) {
    const dt = (now - prevNet.at) / 1000;
    rxKBs = Math.round((rx - prevNet.rx) / dt / 1024);
    txKBs = Math.round((tx - prevNet.tx) / dt / 1024);
  }
  prevNet = { at: now, rx, tx };
  return { rxKBs, txKBs };
}

async function getServicesAndProcesses(cores) {
  const psRes = await run('ps', ['-axo', 'pid=,pcpu=,comm=']);

  let tailscale = false;
  let sshd = false;
  let lumex = false;
  let caffeinate = isKeepAwakeActive();
  const entries = [];
  const bundles = new Set();

  if (psRes.ok) {
    for (const line of psRes.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+([\d.,]+)\s+(.+)$/);
      if (!m) continue;
      const cpu = Number(m[2].replace(',', '.'));
      const full = m[3].trim();
      const base = (full.split('/').pop() || full).replace(/^-/, ''); // login shells show as "-zsh"
      if (/tailscale/i.test(base)) tailscale = true;
      if (base === 'sshd' || base === 'sshd-session') sshd = true;
      if (base === 'Lumex') lumex = true;
      if (base === 'caffeinate') caffeinate = true;
      const bundle = bundleOf(full);
      if (bundle) bundles.add(bundle);
      entries.push({ name: base, pct: cpu / Math.max(1, cores) });
    }
  }

  const processes = psRes.ok ? aggregateProcesses(entries) : null;

  return {
    services: {
      Tailscale: tailscale,
      SSH: sshd,
      Lumex: lumex,
      'Keep Awake': caffeinate,
    },
    processes,
    topProcs: topUnpinned(processes, []),
    runningApps: psRes.ok ? [...bundles] : null,
  };
}

export function isKeepAwakeActive() {
  return Boolean(caffeinateChild && caffeinateChild.exitCode === null && !caffeinateChild.killed);
}

export function setKeepAwake(enabled) {
  if (enabled) {
    if (!isKeepAwakeActive()) {
      const child = spawn('caffeinate', ['-i'], { stdio: 'ignore' });
      const stopped = () => { if (caffeinateChild === child) caffeinateChild = null; };
      child.on('exit', stopped);
      child.on('error', stopped); // without this, a missing caffeinate would crash the Hub
      child.unref();
      caffeinateChild = child;
    }
  } else if (caffeinateChild) {
    try {
      caffeinateChild.kill('SIGTERM');
    } catch {
      // ignore
    }
    caffeinateChild = null;
  }
  return { keepAwake: isKeepAwakeActive() };
}

export function sleepMac({ delayMs = 400 } = {}) {
  setKeepAwake(false);
  if (process.env.FLEET_SLEEP_DRY_RUN === '1') {
    return { sleeping: true, keepAwake: isKeepAwakeActive() };
  }
  const timer = setTimeout(() => {
    try {
      const child = spawn('pmset', ['sleepnow'], { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
    } catch {
      // ignore
    }
  }, delayMs);
  timer.unref();
  return { sleeping: true, keepAwake: isKeepAwakeActive() };
}

export function cleanupMacMetrics() {
  setKeepAwake(false);
}

function estimateMacWatts(cpuPct, chip, battery) {
  const isProOrMax = /Pro|Max|Ultra/i.test(chip);
  const idleW = isProOrMax ? 8 : 5;
  const maxW = isProOrMax ? 48 : 24;
  const est = idleW + (cpuPct / 100) * (maxW - idleW);
  // Add modest charging overhead if actively charging
  const chargeAdd = battery?.state === 'Charging' ? 18 : 0;
  return Math.round(est + chargeAdd);
}

export async function collectMacStatus(machineCfg) {
  const hw = await getStaticHardware();
  const [mem, disk, battery, thermal, net, svc, gpuPct] = await Promise.all([
    getMemoryStats(),
    getDiskStats(),
    getBatteryStats(),
    getThermalState(),
    getNetworkRates(),
    getServicesAndProcesses(hw.cores),
    getGpuPercent(),
  ]);

  const cpuPct = sampleCpuPercent();
  const load = os.loadavg().map((n) => Math.round(n * 100) / 100);
  const estWallW = estimateMacWatts(cpuPct, hw.chip, battery);

  return {
    id: machineCfg.id,
    kind: 'mac',
    name: machineCfg.name || hw.computerName,
    role: machineCfg.role || 'Mac Hub',
    online: true,
    ts: new Date().toISOString(),
    hostname: hw.computerName,
    chip: hw.chip,
    modelId: hw.modelId,
    cores: hw.cores,
    uptimeSec: Math.round(os.uptime()),
    estWallW,
    cpuPct,
    gpuPct,
    gpu: gpuPct !== null ? { utilPct: gpuPct } : null,
    loadAvg: load,
    ramUsedGb: mem.ramUsedGb,
    ramTotalGb: mem.ramTotalGb,
    swapUsedGb: mem.swapUsedGb,
    memoryPressure: mem.pressureLevel,
    memoryPressurePct: mem.pressurePct,
    diskFreeGb: disk.diskFreeGb,
    diskTotalGb: disk.diskTotalGb,
    diskUsedPct: disk.diskUsedPct,
    battery,
    thermal,
    rxKBs: net.rxKBs,
    txKBs: net.txKBs,
    keepAwake: isKeepAwakeActive(),
    services: svc.services,
    processes: svc.processes,
    topProcs: svc.topProcs,
    runningApps: svc.runningApps,
  };
}
