import fs from 'node:fs/promises';
import net from 'node:net';
import { execFile } from 'node:child_process';

export function defaultRun(cmd, args = [], timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message || err) : null,
      });
    });
  });
}

function defaultTcpCheck(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    if (!host || !port) return resolve(false);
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

function procKey(name) {
  return String(name || '').trim().replace(/\.exe$/i, '').toLowerCase();
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function getJsonPath(obj, segments) {
  let cur = obj;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function launchdDomain() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  return `gui/${uid}`;
}

export async function runProbe(probe, ctx = {}) {
  const execRun = ctx.run || defaultRun;
  const tcpCheck = ctx.isTcpPortOpen || defaultTcpCheck;
  const fetchFn = ctx.fetch || globalThis.fetch;
  const statFn = ctx.stat || fs.stat;
  const timeoutMs = probe.timeoutMs || 1500;

  if (probe.type === 'http') {
    const label = probe.label || new URL(probe.url).pathname || 'HTTP';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(probe.url, {
        method: probe.method || 'GET',
        headers: { Accept: 'application/json, text/plain;q=0.8, */*;q=0.5' },
        signal: ctrl.signal,
      });
      const ok = probe.expectStatus.includes(res.status);
      const extracted = [];
      if (ok && probe.extract?.length) {
        const text = await res.text();
        if (text.length <= 65536) {
          try {
            const json = JSON.parse(text);
            for (const item of probe.extract) {
              const val = getJsonPath(json, item.segments);
              if (val === undefined || val === null) continue;
              if (item.kind === 'status') {
                const boolVal = typeof val === 'boolean' ? val : Boolean(val);
                extracted.push({
                  section: item.section || 'Details',
                  row: {
                    kind: 'status',
                    label: item.label,
                    ok: boolVal,
                    value: typeof val === 'boolean' ? (val ? 'Yes' : 'No') : `${val}${item.suffix}`,
                  },
                });
              } else if (item.kind === 'time') {
                extracted.push({
                  section: item.section || 'Details',
                  row: { kind: 'time', label: item.label, at: String(val) },
                });
              } else {
                extracted.push({
                  section: item.section || 'Details',
                  row: { kind: 'kv', label: item.label, value: `${val}${item.suffix}` },
                });
              }
            }
          } catch {
            // Non-JSON response; ignore extract fields cleanly.
          }
        }
      } else {
        await res.body?.cancel?.().catch(() => {});
      }
      return {
        ok,
        required: probe.required,
        label,
        value: ok ? (probe.onLabel || `HTTP ${res.status}`) : (probe.offLabel || `HTTP ${res.status}`),
        extracted,
      };
    } catch (err) {
      const timedOut = err?.name === 'AbortError';
      return {
        ok: false,
        required: probe.required,
        label,
        value: probe.offLabel || (timedOut ? 'Timed out' : 'Unreachable'),
        extracted: [],
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (probe.type === 'tcp') {
    const ok = await tcpCheck(probe.host, probe.port, timeoutMs);
    return {
      ok,
      required: probe.required,
      label: probe.label || `Port ${probe.port}`,
      value: ok ? (probe.onLabel || 'Open') : (probe.offLabel || 'Closed'),
      extracted: [],
    };
  }

  if (probe.type === 'process') {
    const m = ctx.machine;
    const list = m?.processes || m?.topProcs || [];
    const target = procKey(probe.name);
    const matched = list.find((p) => procKey(p.name) === target);
    const ok = Boolean(m?.online && matched);
    return {
      ok,
      required: probe.required,
      label: probe.label || probe.name,
      value: ok ? (probe.onLabel || 'Running') : (probe.offLabel || 'Stopped'),
      extracted: [],
    };
  }

  if (probe.type === 'launchd') {
    if (ctx.machine?.kind && ctx.machine.kind !== 'mac') {
      return {
        ok: false,
        required: probe.required,
        label: probe.label || probe.launchdLabel,
        value: 'Unsupported host',
        extracted: [],
      };
    }
    const target = `${launchdDomain()}/${probe.launchdLabel}`;
    const res = await execRun('launchctl', ['print', target], timeoutMs);
    if (!res.ok) {
      return {
        ok: false,
        required: probe.required,
        label: probe.label || probe.launchdLabel,
        value: probe.offLabel || 'Not loaded',
        extracted: [],
      };
    }
    const stateMatch = res.stdout.match(/^\s*state\s*=\s*(\S+)/m);
    const pidMatch = res.stdout.match(/^\s*pid\s*=\s*(\d+)/m);
    const running = stateMatch ? stateMatch[1].toLowerCase() === 'running' : Boolean(pidMatch);
    return {
      ok: running,
      required: probe.required,
      label: probe.label || probe.launchdLabel,
      value: running ? (probe.onLabel || 'Running') : (probe.offLabel || 'Stopped'),
      extracted: [],
    };
  }

  if (probe.type === 'docker') {
    const res = await execRun(
      'docker',
      ['inspect', '--format', '{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}', probe.container],
      timeoutMs
    );
    if (!res.ok) {
      return {
        ok: false,
        required: probe.required,
        label: probe.label || probe.container,
        value: probe.offLabel || 'Stopped',
        extracted: [],
      };
    }
    const [runningStr = '', health = ''] = res.stdout.trim().split('|');
    const isRunning = runningStr === 'true';
    const healthy = isRunning && (!health || health === 'healthy');
    const val = healthy
      ? (probe.onLabel || (health === 'healthy' ? 'Healthy' : 'Running'))
      : isRunning
        ? `Container ${health}`
        : (probe.offLabel || 'Stopped');
    return {
      ok: healthy,
      required: probe.required,
      label: probe.label || probe.container,
      value: val,
      extracted: [],
    };
  }

  if (probe.type === 'file') {
    const label = probe.label || probe.path.split('/').pop() || 'File';
    try {
      const st = await statFn(probe.path);
      const extracted = [];
      if (probe.showSize) {
        extracted.push({
          section: 'Details',
          row: { kind: 'kv', label: `${label} size`, value: formatBytes(st.size) },
        });
      }
      if (probe.showMtime && st.mtime) {
        extracted.push({
          section: 'Details',
          row: { kind: 'time', label: `${label} updated`, at: st.mtime.toISOString() },
        });
      }
      return {
        ok: true,
        required: probe.required,
        label,
        value: probe.onLabel || 'Present',
        extracted,
      };
    } catch {
      return {
        ok: false,
        required: probe.required,
        label,
        value: probe.offLabel || 'Missing',
        extracted: [],
      };
    }
  }

  return { ok: false, required: probe.required, label: probe.label || probe.type, value: 'Unknown probe', extracted: [] };
}

export async function runControl(control, op, ctx = {}) {
  const execRun = ctx.run || defaultRun;
  if (!control) {
    return { ok: false, status: 400, error: 'This service is read-only (no control configured).' };
  }

  if (control.type === 'launchd') {
    const target = `${launchdDomain()}/${control.label}`;
    if (op === 'start') {
      const res = await execRun('launchctl', ['kickstart', target], 10_000);
      if (!res.ok) return { ok: false, status: 500, error: res.stderr.trim() || res.error || 'launchctl kickstart failed.' };
      return { ok: true, status: 200, message: `Started ${control.label}.` };
    }
    if (op === 'restart') {
      const res = await execRun('launchctl', ['kickstart', '-k', target], 10_000);
      if (!res.ok) return { ok: false, status: 500, error: res.stderr.trim() || res.error || 'launchctl restart failed.' };
      return { ok: true, status: 200, message: `Restarted ${control.label}.` };
    }
    if (op === 'stop') {
      const res = await execRun('launchctl', ['kill', 'SIGTERM', target], 10_000);
      if (!res.ok) return { ok: false, status: 500, error: res.stderr.trim() || res.error || 'launchctl stop failed.' };
      return { ok: true, status: 200, message: `Stopped ${control.label}.` };
    }
    return { ok: false, status: 400, error: `Unsupported launchd operation: ${op}` };
  }

  if (control.type === 'docker') {
    if (!['start', 'stop', 'restart'].includes(op)) {
      return { ok: false, status: 400, error: `Unsupported docker operation: ${op}` };
    }
    const res = await execRun('docker', [op, control.container], 20_000);
    if (!res.ok) return { ok: false, status: 500, error: res.stderr.trim() || res.error || `docker ${op} failed.` };
    return { ok: true, status: 200, message: `Docker ${op}: ${control.container}.` };
  }

  return { ok: false, status: 400, error: `Unsupported control driver: ${control.type}` };
}

export async function evaluateDeclarativeService(spec, ctx) {
  const { machine, transition = null, busy = false } = ctx;
  const online = Boolean(machine?.online);

  if (!online) {
    const canWakeStart = Boolean(spec.control?.wakeOnStart && machine?.macAddress);
    const hostWaking = Boolean(machine?.waking);
    const startLabel = hostWaking ? 'Start when ready' : 'Wake & Start';
    const statusText = transition === 'waking'
      ? 'Waking host…'
      : transition === 'starting'
        ? 'Starting…'
        : hostWaking ? 'Host is waking…' : 'Offline';
    return {
      id: spec.id,
      name: spec.name,
      icon: spec.icon,
      machineId: spec.machineId,
      machineName: machine?.name || spec.machineId,
      description: spec.description,
      running: false,
      degraded: false,
      available: Boolean(canWakeStart),
      statusText,
      transition,
      url: spec.url,
      busy: Boolean(busy || transition),
      startAction: !transition && canWakeStart
        ? { action: `service:${spec.id}:wake-start`, label: startLabel, confirm: false }
        : null,
      stopAction: null,
      actions: [],
      sections: [
        {
          id: 'health',
          title: 'Status',
          rows: [],
          emptyNote: `${machine?.name || spec.machineId} is ${hostWaking ? 'waking' : 'offline'}.${!canWakeStart ? '' : hostWaking ? ' Use Start when ready to launch this service once it is on.' : ' Use Wake & Start to power it on and launch this service.'}`,
        },
      ],
    };
  }

  const settled = await Promise.allSettled(spec.probes.map((p) => runProbe(p, ctx)));
  const results = settled.map((s, idx) => {
    if (s.status === 'fulfilled') return s.value;
    return {
      ok: false,
      required: spec.probes[idx]?.required !== false,
      label: spec.probes[idx]?.label || spec.probes[idx]?.type || `Check ${idx + 1}`,
      value: 'Probe error',
      extracted: [],
    };
  });

  const required = results.filter((r) => r.required);
  const checkSet = required.length ? required : results;
  const passedCount = checkSet.filter((r) => r.ok).length;
  const running = checkSet.length > 0 && passedCount === checkSet.length && transition !== 'closing';
  const degraded = !transition && passedCount > 0 && passedCount < checkSet.length;

  let statusText = running ? 'Running' : degraded ? 'Degraded' : 'Stopped';
  if (transition === 'waking') statusText = 'Waking host…';
  else if (transition === 'starting') statusText = 'Starting…';
  else if (transition === 'closing') statusText = 'Stopping…';
  else if (transition === 'restarting') statusText = 'Restarting…';

  const sections = [];
  if (results.length > 0) {
    sections.push({
      id: 'health',
      title: 'Checks',
      rows: results.map((r) => ({
        kind: 'status',
        label: r.label,
        ok: r.ok,
        tone: r.ok ? 'ok' : (degraded ? 'warn' : 'off'),
        value: r.value,
      })),
    });
  }

  // Group extracted declarative details into their own sections.
  const detailGroups = new Map();
  for (const r of results) {
    for (const ex of r.extracted || []) {
      const title = ex.section || 'Details';
      if (!detailGroups.has(title)) detailGroups.set(title, []);
      detailGroups.get(title).push(ex.row);
    }
  }
  for (const [title, rows] of detailGroups.entries()) {
    sections.push({
      id: `details-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      title,
      rows,
    });
  }

  let startAction = null;
  let stopAction = null;
  const extraActions = [];

  if (spec.control && !transition) {
    if (!running) {
      startAction = {
        action: `service:${spec.id}:start`,
        label: spec.control.startLabel || 'Start',
        confirm: false,
      };
    }
    if (running || degraded) {
      stopAction = {
        action: `service:${spec.id}:stop`,
        label: spec.control.stopLabel || 'Stop',
        confirm: spec.control.confirmStop !== false,
      };
    }
    if (running && spec.control.allowRestart) {
      extraActions.push({
        action: `service:${spec.id}:restart`,
        label: 'Restart',
        confirm: false,
      });
    }
  }

  return {
    id: spec.id,
    name: spec.name,
    icon: spec.icon,
    machineId: spec.machineId,
    machineName: machine?.name || spec.machineId,
    description: spec.description,
    running,
    degraded,
    available: true,
    blocksAutoShutdown: spec.blocksAutoShutdown,
    statusText,
    transition,
    url: spec.url,
    busy: Boolean(busy || transition),
    startAction,
    stopAction,
    actions: extraActions,
    sections,
  };
}
