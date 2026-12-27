// Warns when TailRemote's Direct Network port is open to the network. The rule that blocks it is loaded by root
// (scripts/install-screen-firewall.sh), which notes "<port> <unix time>" in a file each time it finds the rule working.
import fs from 'node:fs';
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
