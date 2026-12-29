// Unlocks a PC from its screen in Fleet: a phone proves who it is with Face ID or its passcode, and the page that shows
// the PC's screen then types the PIN on the lock screen. Fleet.app does the same with Touch ID, without the Hub's copy.
//
// The PIN is in this Mac's Keychain. It leaves the Hub only for a ticket: random, for one PC, used once, and gone after
// 30 seconds. The agent on the PC locks it again when nobody renews the hold.
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const TICKET_TTL_MS = 30_000;
// Windows asks for more than the PIN after a few wrong ones.
const MAX_TRIES = 2;
const PIN_RE = /^[\x20-\x7e]{4,127}$/;

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Reads what `security add-generic-password -a fleet-dashboard -s fleet-unlock-<id> -w` saved. */
function readKeychain(id) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/security', ['find-generic-password', '-a', 'fleet-dashboard', '-s', `fleet-unlock-${id}`, '-w'], { timeout: 10_000 }, (err, stdout) => {
      if (err) reject(fail(409, 'No PIN is saved in Keychain on the Hub.'));
      else resolve(String(stdout).replace(/\n$/, ''));
    });
  });
}

/** `ask(machine, body)` reads the agent's lock, or renews the hold when `body` is given: { ok, data }. */
export function createUnlock({ machines, ask, readPin = readKeychain, now = Date.now }) {
  const allowed = new Map(machines.filter((m) => m.type === 'remote-win' && m.agentUrl && m.remote?.unlock === true).map((m) => [m.id, m]));
  const tickets = new Map(); // ticket -> { id, expiresAt }
  const tries = new Map(); // machine id -> PINs handed out since it was last seen unlocked

  function machine(id) {
    const found = allowed.get(id);
    if (!found) throw fail(404, "Fleet isn't set up to unlock this machine.");
    return found;
  }

  async function state(id) {
    const res = await ask(machine(id));
    if (!res.ok || typeof res.data?.locked !== 'boolean') throw fail(502, "The PC doesn't say whether it is locked. Its Fleet agent may be asleep or need an update.");
    if (!res.data.locked) tries.delete(id);
    return { locked: res.data.locked, held: res.data.held === true };
  }

  return {
    has: (id) => allowed.has(id),
    state,

    /** Only call this once the person has proved who they are. */
    async ticket(id) {
      const { locked } = await state(id);
      if (!locked) throw fail(409, 'The PC is already unlocked.');
      if ((tries.get(id) || 0) >= MAX_TRIES) throw fail(429, "Fleet's PIN didn't work twice, so it stopped trying. Type it yourself this time.");
      for (const [key, t] of tickets) if (t.expiresAt <= now()) tickets.delete(key);
      const ticket = crypto.randomBytes(32).toString('base64url');
      tickets.set(ticket, { id, expiresAt: now() + TICKET_TTL_MS });
      return ticket;
    },

    async redeem(id, ticket) {
      machine(id);
      const found = typeof ticket === 'string' ? tickets.get(ticket) : undefined;
      if (found) tickets.delete(ticket);
      if (!found || found.id !== id || found.expiresAt <= now()) throw fail(403, 'That took too long. Try again.');
      const pin = await readPin(id);
      if (!PIN_RE.test(pin)) throw fail(409, 'The PIN in Keychain has characters Fleet cannot type.');
      if ((tries.get(id) || 0) >= MAX_TRIES) throw fail(429, 'Type the PIN yourself this time.');
      tries.set(id, (tries.get(id) || 0) + 1);
      return pin;
    },

    async hold(id) {
      const res = await ask(machine(id), { action: 'hold' });
      if (!res.ok) throw fail(502, "The PC didn't answer.");
    },
  };
}
