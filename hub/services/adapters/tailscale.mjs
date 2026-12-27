import fs from 'node:fs';
import { parseTailscaleStatus } from '../../drop.mjs';
import { dayText, loginState } from '../../login-reminders.mjs';
import { defaultRun } from '../drivers.mjs';

const BINS = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale'];
let cachedBin = null;
function tailscaleBin() {
  if (cachedBin !== null) return cachedBin;
  cachedBin = BINS.find((p) => fs.existsSync(p)) || 'tailscale';
  return cachedBin;
}

const STATUS_TTL_MS = 15_000;
const statusCacheByRun = new WeakMap(); // runFn -> { at, res, inFlight }

async function getTailscaleStatusRes(run, { forceFresh = false } = {}) {
  let state = statusCacheByRun.get(run);
  if (!state) {
    state = { at: 0, res: null, inFlight: null };
    statusCacheByRun.set(run, state);
  }
  const now = Date.now();
  if (!forceFresh && state.at > 0 && now - state.at < STATUS_TTL_MS) {
    return state.res;
  }
  if (!forceFresh && state.inFlight) {
    return state.inFlight;
  }
  const job = run(tailscaleBin(), ['status', '--json'], 1500)
    .then((res) => {
      state.res = res;
      state.at = Date.now();
      return res;
    })
    .finally(() => {
      if (state.inFlight === job) state.inFlight = null;
    });
  state.inFlight = job;
  return job;
}
function agoText(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} days ago`;
}

function deviceRow(spec, device, now, dropTo) {
  const login = loginState(device, now);
  // Short enough for one line on a phone, so a login problem replaces the address.
  const sub = login
    ? `Login ${login === 'expired' ? 'expired' : 'expires'} ${dayText(Date.parse(device.keyExpiry))}`
    : [
      device.tailscaleIp,
      device.isSelf && 'Hub',
      !device.online && device.lastSeen && `Last seen ${agoText(now - Date.parse(device.lastSeen))}`,
    ].filter(Boolean).join(' · ');
  return {
    kind: 'status',
    label: device.suggestedName,
    ok: device.online,
    ...(login ? { tone: 'warn' } : {}),
    value: device.online ? 'Online' : 'Offline',
    dotOnly: true,
    sub,
    actions: [
      dropTo && { icon: 'send', label: 'Send with Drop', dropTo },
      { icon: 'copy', label: 'Copy address', copyText: device.dnsName || device.tailscaleIp },
      device.online && !device.isSelf && { icon: 'pulse', label: 'Test connection', action: `service:${spec.id}:ping-${device.tailscaleIp}` },
    ].filter(Boolean),
  };
}

/** The Rex app joins the tailnet as a device of its own, named after the machine it runs on. */
const isRex = (device) => /-rex$/.test(device.dnsLabel || '');
const onlineText = (devices) => `${devices.filter((d) => d.online).length} of ${devices.length}`;

/** Reads `tailscale ping` output. It exits with an error when only a relay works, so the text decides, not the exit code. */
function pingResult(name, stdout) {
  const pong = [...stdout.matchAll(/^pong from .* via (.+) in ([\d.]+)(\w+)$/gm)].at(-1);
  if (!pong) return null;
  const [, via, time, unit] = pong;
  const relay = /^(?:DERP|peer-relay)\b/i.test(via);
  return `${name} answered in ${time} ${unit}, ${relay ? 'through a relay, which is slower than a direct connection' : 'with a direct connection'}.`;
}

function disconnected(status) {
  if (!status) return { title: 'Tailscale isn\'t responding', text: 'Check that the Tailscale app is open on the Hub Mac.', status: 'Not responding' };
  if (status.BackendState === 'NeedsLogin') return { title: 'Tailscale needs you to log in', text: 'Open Tailscale on the Hub Mac and log in again.', status: 'Logged out' };
  if (status.BackendState !== 'Running') return { title: 'Tailscale is disconnected', text: 'Open Tailscale on the Hub Mac and connect.', status: 'Disconnected' };
  if (status.Self?.Online === false) return { title: 'The Hub Mac can\'t reach Tailscale', text: 'Check its internet connection.', status: 'No connection' };
  return null;
}

function warning(status, devices, now) {
  const health = (Array.isArray(status.Health) ? status.Health : []).filter(Boolean);
  if (health.length) return { title: 'Tailscale reports a problem', text: health.join(' '), tone: 'warn' };
  const names = (state) => devices.filter((d) => loginState(d, now) === state).map((d) => d.suggestedName).join(', ');
  const expired = names('expired');
  const expiring = names('expiring');
  if (!expired && !expiring) return null;
  return {
    title: expired ? 'A Tailscale login has expired' : 'A Tailscale login expires soon',
    text: [expired && `Expired: ${expired}.`, expiring && `Expires soon: ${expiring}.`, 'Log in again on the device.'].filter(Boolean).join(' '),
    tone: 'warn',
  };
}

/** Never changes Tailscale: shows the Hub Mac's Tailscale connection and every device on the tailnet. Offline devices are normal, not a problem. */
export default {
  id: 'tailscale',

  async probe(spec, ctx) {
    const run = ctx.run || defaultRun;
    const res = await getTailscaleStatusRes(run, { forceFresh: Boolean(ctx.forceFresh) });
    let status = null;
    try { status = res.ok ? JSON.parse(res.stdout) : null; } catch { /* shown as not responding */ }

    const now = Date.now();
    const problem = disconnected(status);
    const devices = problem ? [] : parseTailscaleStatus(status).list
      .sort((a, b) => b.isSelf - a.isSelf || b.online - a.online || a.suggestedName.localeCompare(b.suggestedName));
    const own = devices.filter((d) => !isRex(d));
    const rex = devices.filter(isRex);
    const rowOf = (d) => deviceRow(spec, d, now, ctx.dropDeviceFor?.(d.ips));
    const alert = problem || warning(status, devices, now);
    const expiries = devices.map((d) => Date.parse(d.keyExpiry)).filter((at) => at > now);

    return {
      id: spec.id,
      name: spec.name,
      icon: spec.icon,
      machineId: spec.machineId,
      machineName: ctx.machine.name,
      description: spec.description,
      running: !problem,
      degraded: Boolean(alert),
      statusText: problem ? problem.status : 'Connected',
      url: spec.url,
      alert,
      facts: problem ? [] : [
        { label: 'Online', value: onlineText(own) },
        ...(expiries.length ? [{ label: 'Next login expiry', value: dayText(Math.min(...expiries)) }] : []),
      ],
      sections: [{
        id: 'devices',
        title: 'Devices',
        rows: own.map(rowOf),
        emptyNote: 'Devices are listed when Tailscale is connected.',
      }, {
        id: 'rex',
        title: 'Rex',
        summary: `${onlineText(rex)} online`,
        collapsed: true,
        rows: rex.map(rowOf),
      }],
    };
  },

  async action(spec, op, ctx) {
    const run = ctx.run || defaultRun;
    const ip = op.startsWith('ping-') ? op.slice('ping-'.length) : null;
    if (!ip) return { status: 400, data: { error: `Unsupported action: ${op}` } };
    // Only devices on the tailnet can be pinged, never an address from the request.
    const { stdout } = await getTailscaleStatusRes(run, { forceFresh: Boolean(ctx.forceFresh) });
    const device = parseTailscaleStatus(stdout).list.find((d) => d.tailscaleIp === ip && !d.isSelf);
    if (!device) return { status: 404, data: { error: 'That device is not on your tailnet.' } };
    // Stops at the first direct answer. The first ones often use a relay while a direct path is found.
    const res = await run(tailscaleBin(), ['ping', '--c', '5', '--timeout', '2s', device.tailscaleIp], 15_000);
    const message = pingResult(device.suggestedName, res.stdout);
    if (!message) return { status: 504, data: { error: `${device.suggestedName} didn't answer.` } };
    return { status: 200, data: { ok: true, message } };
  },
};
