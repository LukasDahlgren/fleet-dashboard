// Warns when TailRemote's Direct Network port is open to the network. The rule that blocks it is loaded by root
// (scripts/install-screen-firewall.sh), which notes "<port> <unix time>" in a file each time it finds the rule working.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readDirect } from './screen-proxy.mjs';

const STATUS_FILE = '/Library/Application Support/FleetScreenFirewall/status';
const MAX_AGE_S = 12 * 60; // checked every 5 minutes
const CHECK_MS = 60_000;
const BAD_CHECKS = 3; // after sleep or a restart the note is old until the next check

/** True when Direct Network is on and nothing shows that its port is blocked. */
export function portIsOpen(direct, status, now = Date.now()) {
  if (!direct) return false;
  const [port, at] = String(status ?? '').trim().split(' ').map(Number);
  const age = now / 1000 - at;
  return !(port === direct.port && age < MAX_AGE_S && age > -60);
}

export function createScreenFirewall({ notify, statusFile = STATUS_FILE, direct = readDirect }) {
  let bad = 0;
  async function check() {
    const setup = direct();
    let status = '';
    try { status = fs.readFileSync(statusFile, 'utf8'); } catch { /* not installed, or the rule is missing */ }
    bad = portIsOpen(setup, status) ? bad + 1 : 0;
    if (bad === BAD_CHECKS) {
      await notify({
        title: 'Screen port is open',
        body: `The firewall rule for port ${setup.port} is missing, so TailRemote can be reached from the Mac's network with its passcode.`,
      });
    }
  }
  return {
    check,
    /** The warning to show on the Mac, or undefined. */
    warning: () => (bad >= BAD_CHECKS ? 'screen port is open to the network, the firewall rule is missing' : undefined),
    start() {
      const run = () => check().catch((err) => console.error('[screen] Firewall check failed:', err.message));
      void run();
      setInterval(run, CHECK_MS).unref();
    },
  };
}

const LABEL = 'com.lukasdahlgren.fleet-screen-firewall';
const TAILREMOTE = '/Applications/TailRemote.app/Contents/MacOS/TailRemote';
const IDLE_MS = 2 * 60_000;
const IDLE_CHECK_MS = 15_000; // often enough to notice a short look

/** The switch for viewing this Mac on a phone. The script opens the port only behind the rule, and drops the rule only once the port is closed. */
export function createScreenShare({
  direct = readDirect,
  script = fileURLToPath(new URL('../scripts/mac-screen.sh', import.meta.url)),
  helper = `/Library/PrivilegedHelperTools/${LABEL}`,
  rule = `/Library/LaunchDaemons/${LABEL}.plist`,
  run = promisify(execFile),
  notify = async () => {},
  onChange = () => {},
} = {}) {
  let busy = false;
  let lastUsed = null; // when someone last viewed, or it was turned on. Null while off.
  let failed = false;
  // A rule left behind still stops Private Relay, so that counts as on and can be turned off again.
  const view = () => ({ on: Boolean(direct()) || fs.existsSync(rule), ready: fs.existsSync(helper) });
  /** Someone is viewing. No answer counts as nobody, so it still turns off when TailRemote has quit. */
  async function hasViewer() {
    try {
      const { stdout } = await run(TAILREMOTE, ['status'], { timeout: 15_000 });
      return /^Sessions:/m.test(stdout) && !/^Sessions:\s*none\s*$/m.test(stdout);
    } catch {
      return false;
    }
  }
  const share = {
    view,
    /** Turns it off once nobody has viewed for 2 minutes. */
    async check(now = Date.now()) {
      if (!view().on) { lastUsed = null; failed = false; return; }
      if (busy || !view().ready) return;
      if (lastUsed === null || await hasViewer()) lastUsed = now;
      if (now - lastUsed < IDLE_MS) return;
      const res = await share.set(false);
      if (res.status === 200) {
        console.log('[screen] View on phone turned off, as nobody was viewing.');
        return onChange();
      }
      if (failed) return; // tried again at every check, but said once
      failed = true;
      await notify({ title: "View on phone didn't turn off", body: res.data.error });
    },
    start() {
      const tick = () => share.check().catch((err) => console.error('[screen] Idle check failed:', err.message));
      void tick();
      setInterval(tick, IDLE_CHECK_MS).unref();
    },
    async set(on) {
      if (busy) return { status: 409, data: { error: 'Already switching. Try again in a moment.' } };
      if (!view().ready) return { status: 409, data: { error: 'Set this up once on the Mac: run scripts/mac-screen.sh setup in the Fleet folder.' } };
      busy = true;
      try {
        await run(script, [on ? 'on' : 'off'], { timeout: 40_000 });
        lastUsed = on ? Date.now() : null;
        return { status: 200, data: { ok: true, ...view() } };
      } catch (err) {
        const reason = String(err.stderr || '').trim().split('\n').pop();
        console.error('[screen] Switching failed:', reason || err.code || err.signal);
        return { status: 502, data: { error: reason || `Couldn't turn it ${on ? 'on' : 'off'}.` } };
      } finally {
        busy = false;
      }
    },
  };
  return share;
}
