'use strict';

/* What runs in WSL: the default distro, its servers and Docker. Checking on it never starts WSL; `start` does. */

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT_PATH = path.join(__dirname, 'wsl-status.sh');
// Longer than the 15 s WSL waits before stopping an idle distro, so checking on it shouldn't keep it running.
const TTL_MS = 20_000;
// Part of WSL itself: DNS.
const SYSTEM_PROCESSES = new Set(['systemd-resolved', 'systemd-resolve']);
const SYSTEM_PORTS = new Set([53]);

function wslExe(args, { input = '', timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      'wsl.exe',
      args,
      { windowsHide: true, timeout, maxBuffer: 1024 * 1024, env: { ...process.env, WSL_UTF8: '1' } },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    );
    child.stdin.on('error', () => {}); // wsl.exe ended before reading it
    child.stdin.end(input);
  });
}

/** WSL stops a distro soon after its last Windows-side process ends, so this one stays until WSL is shut down. */
function holdOpen(distro) {
  const child = spawn('wsl.exe', ['-d', distro, '-e', 'sleep', 'infinity'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', (err) => console.error('[pc-dashboard] Could not start WSL:', err.message));
  child.unref();
}

const CONTAINER_ACTIONS = { start: 'Started', stop: 'Stopped', restart: 'Restarted' };

/** The default distro in `wsl -l -v`, which has a star. The state column is translated by Windows, so it isn't read. */
function parseDefaultDistro(text) {
  return text.match(/^\s*\*\s+(\S+)/m)?.[1] || null;
}

const isLoopback = (host) => host === '[::1]' || /^127\./.test(host);

/** Named after its project folder in ~/code when it has one, since "node" says little. */
function projectOf(cwd) {
  return cwd.match(/^\/(?:home\/[^/]+|root)\/code\/([^/]+)/)?.[1] || null;
}

function parseServers(lines, procs) {
  const byKey = new Map();
  for (const line of lines) {
    const local = line.trim().split(/\s+/)[3] || '';
    const at = local.lastIndexOf(':');
    const port = Number(local.slice(at + 1));
    const host = local.slice(0, at).replace(/%.*$/, '');
    if (at < 0 || !Number.isInteger(port) || port <= 0) continue;
    const owner = line.match(/\(\("([^"]*)",pid=(\d+)/);
    const proc = owner ? procs.get(owner[2]) : null;
    const program = proc?.program || owner?.[1] || null;
    // Published container ports are listed with their container.
    if (program === 'docker-proxy' || SYSTEM_PROCESSES.has(program) || (!program && SYSTEM_PORTS.has(port))) continue;
    const key = `${owner?.[2] || ''}:${port}`;
    const server = byKey.get(key) || { port, program, project: proc?.project || null, local: true };
    server.local = server.local && isLoopback(host);
    byKey.set(key, server);
  }
  return [...byKey.values()].sort((a, b) => a.port - b.port);
}

/** "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 5432/tcp" -> [{ port: 8080, local: false }]. Unpublished ports are left out. */
function parsePublishedPorts(text) {
  const ports = new Map();
  for (const item of text.split(',')) {
    const match = item.trim().match(/^(.*):(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/tcp$/);
    if (!match) continue;
    const first = Number(match[2]);
    const last = Math.min(Number(match[3] || first), first + 20);
    for (let port = first; port <= last; port++) {
      ports.set(port, (ports.get(port) ?? true) && isLoopback(match[1]));
    }
  }
  return [...ports].map(([port, local]) => ({ port, local })).sort((a, b) => a.port - b.port);
}

/** Null when the output is cut short. `cpu` holds running totals, for the share since the previous check. */
function parseStatus(text) {
  const rows = text.split(/\r?\n/).map((line) => line.split('\t'));
  if (!rows.some(([kind]) => kind === 'end')) return null;
  const all = (kind) => rows.filter((row) => row[0] === kind).map((row) => row.slice(1));
  const number = (kind) => {
    const n = Number(all(kind)[0]?.[0] || NaN);
    return Number.isFinite(n) ? n : null;
  };
  const gb = (kb) => (kb === null ? null : Math.round((kb / 1024 / 1024) * 10) / 10);

  const procs = new Map(all('proc').map(([pid, exe = '', cwd = '']) => [pid, {
    program: path.posix.basename(exe.replace(/ \(deleted\)$/, '')) || null,
    project: projectOf(cwd),
  }]));
  const total = number('MemTotal:');
  const available = number('MemAvailable:');
  const [cpuAll, cpuIdle] = (all('cpu')[0] || []).map(Number);
  const engine = all('docker')[0]?.[0] || null;

  return {
    cpu: Number.isFinite(cpuAll) && Number.isFinite(cpuIdle) ? { all: cpuAll, idle: cpuIdle } : null,
    details: {
      os: all('os')[0]?.[0] || null,
      uptimeSec: number('uptime') === null ? null : Math.round(number('uptime')),
      ramUsedGb: total === null || available === null ? null : gb(total - available),
      ramTotalGb: gb(total),
      diskUsedGb: gb(number('disk')),
      failedUnits: all('failed').map(([unit]) => unit),
      servers: parseServers(all('listen').map(([line]) => line), procs),
      docker: engine && {
        running: engine === 'running',
        containers: all('container').map(([name, image, state, status, ports = '', project = '']) => ({
          name, image, state, status, ports: parsePublishedPorts(ports), project: project || null,
        })),
        images: all('image').map(([name, size]) => ({ name, size })),
      },
    },
  };
}

function createWslMonitor({ exec = wslExe, hold = holdOpen, startTimeoutMs = 30_000, readScript = () => fs.promises.readFile(SCRIPT_PATH, 'utf8') } = {}) {
  let cache = { at: 0, value: null };
  let inFlight = null;
  let prevCpu = null;

  async function collect() {
    const distro = parseDefaultDistro((await exec(['-l', '-v'])).stdout);
    if (!distro) return null; // no WSL here
    const running = (await exec(['-l', '--running', '-q'])).stdout.split(/\r?\n/).some((line) => line.trim() === distro);
    if (!running) {
      prevCpu = null;
      return { distro, running: false };
    }
    // Windows checkouts can have CRLF line endings, which bash trips over.
    const input = (await readScript()).replace(/\r/g, '');
    const status = parseStatus((await exec(['-d', distro, '-u', 'root', '-e', 'bash', '-s'], { input, timeout: 12_000 })).stdout);
    if (!status) return { distro, running: true, error: 'WSL didn\'t answer.' };
    const { cpu, details } = status;
    let cpuPct = null;
    if (cpu && prevCpu && cpu.all > prevCpu.all) {
      const idle = (cpu.idle - prevCpu.idle) / (cpu.all - prevCpu.all);
      cpuPct = Math.min(100, Math.max(0, Math.round((1 - idle) * 100)));
    }
    prevCpu = cpu;
    return { distro, running: true, cpuPct, ...details };
  }

  function refresh() {
    inFlight ??= collect()
      .catch((err) => {
        console.error('[pc-dashboard] WSL check failed:', err.message);
        return cache.value;
      })
      .then((value) => {
        cache = { at: Date.now(), value };
        return value;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  /** The last known state right away, checked again in the background when it's old. */
  function current() {
    if (Date.now() - cache.at >= TTL_MS) void refresh();
    return cache.value;
  }

  /** A check that began after this call, not one already under way. */
  async function recheck() {
    if (inFlight) await inFlight;
    return refresh();
  }

  async function start() {
    const before = await recheck();
    if (!before) return { ok: false, error: 'WSL isn\'t installed on this PC.' };
    if (before.running) return { ok: true, message: 'WSL is already running.' };
    hold(before.distro);
    const deadline = Date.now() + startTimeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(1000, startTimeoutMs / 5)));
      const now = await recheck();
      if (now?.running && !now.error) return { ok: true, message: 'WSL is running.' };
    }
    return { ok: false, error: 'WSL didn\'t start in time.' };
  }

  /** Only for containers in the list, so the name can't be anything else. */
  async function container(name, action) {
    if (!Object.hasOwn(CONTAINER_ACTIONS, action)) return { ok: false, error: 'Unknown container action.' };
    const status = await recheck();
    if (!status?.docker?.containers.some((c) => c.name === name)) return { ok: false, error: 'That container is gone.' };
    // Docker gives a container 10 s to stop by itself.
    const res = await exec(['-d', status.distro, '-u', 'root', '-e', 'docker', action, name], { timeout: 35_000 });
    await recheck();
    if (res.ok) return { ok: true, message: `${CONTAINER_ACTIONS[action]} ${name}.` };
    const reason = (res.stderr || '').trim().split(/\r?\n/)[0].slice(0, 300);
    return { ok: false, error: reason || `Could not ${action} ${name}.` };
  }

  return { current, refresh, start, container };
}

module.exports = { createWslMonitor, parseDefaultDistro, parsePublishedPorts, parseStatus };
