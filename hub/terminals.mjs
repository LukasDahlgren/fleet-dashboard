// Terminal button: lists each machine's Rex sessions and opens one named "fleet".
// Clients open the session in the Rex app through its rex:// link. Allowed devices can also use it inside
// Fleet: terminal-live.mjs decides who, and reads and types through call().
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { NotConnected, createRexConnections } from './rex-connection.mjs';

export const FLEET_SESSION = 'fleet';
const SESSION_ID_RE = /^session:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SERVER_RE = /^(?:(?:https?|ssh):\/\/)?[a-z0-9][a-z0-9.@_-]*(?::\d{1,5})?$/i;
const MAX_AGE_MS = 15_000;
const RECONNECT_MS = 30_000;
const FIRST_LOOK_MS = 1500;
const REX_PATHS = [
  '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex',
  '/opt/homebrew/bin/rex',
  '/usr/local/bin/rex',
];

/** The link Rex's own "Copy Session Link" gives. Null for anything that isn't a session ID. */
export function sessionLink(sessionId) {
  return SESSION_ID_RE.test(String(sessionId)) ? `rex://session/${sessionId}` : null;
}

/** `rex: true` is this machine's own server, a string is another one's address. Null when not set up. */
export function rexServerArgs(rex) {
  if (rex === true) return [];
  if (typeof rex !== 'string' || !SERVER_RE.test(rex)) return null;
  return ['-S', rex.includes('://') ? rex : `https://${rex}`];
}

export function parseSessions(stdout) {
  const { sessions } = JSON.parse(stdout);
  return (sessions || []).flatMap((s) => {
    const url = sessionLink(s?.session_id);
    return url ? [{ id: s.session_id, label: String(s.label || 'Untitled').slice(0, 100), url }] : [];
  });
}

export function createTerminals({ rexPath, runRex, connections = createRexConnections() } = {}) {
  const cliUntil = new Map(); // server -> when to try an open connection again
  const cache = new Map();    // machine id -> { at, ready, sessions }
  const inFlight = new Map(); // machine id -> Promise of the refreshed entry
  const opening = new Map();  // machine id -> Promise, so a double tap makes one session

  let resolvedBin;
  // A Hub started from inside a Rex terminal must not inherit that terminal's server.
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('REX_')));

  const exec = runRex || ((args, input) => new Promise((resolve, reject) => {
    if (resolvedBin === undefined) {
      resolvedBin = rexPath || REX_PATHS.find((p) => fs.existsSync(p)) || null;
    }
    if (!resolvedBin) return reject(new Error('Rex is not installed on the Hub.'));
    const child = execFile(resolvedBin, ['--autostart=false', '--timeout', '10s', ...args], { timeout: 12_000, maxBuffer: 8 * 1024 * 1024, env: cleanEnv }, (err, stdout) => {
      if (err) {
        if (!rexPath && err.code === 'ENOENT') resolvedBin = undefined;
        reject(err);
      } else {
        resolve(String(stdout));
      }
    });
    child.stdin?.on('error', () => {}); // it may exit without reading
    child.stdin?.end(input);
  }));

  function refresh(machine) {
    if (inFlight.has(machine.id)) return inFlight.get(machine.id);
    const job = exec([...rexServerArgs(machine.rex), 'ls', '--json'])
      .then((out) => ({ at: Date.now(), ready: true, sessions: parseSessions(out) }))
      .catch(() => ({ at: Date.now(), ready: false, sessions: [] }))
      .then((entry) => { cache.set(machine.id, entry); return entry; })
      .finally(() => inFlight.delete(machine.id));
    inFlight.set(machine.id, job);
    return job;
  }

  /** For the fleet status: the last known sessions, refreshed in the background so Rex never slows it down. */
  async function view(machine, { online, fresh = false }) {
    if (!rexServerArgs(machine.rex)) return undefined;
    if (!online) {
      cache.delete(machine.id);
      return { ready: false, sessions: [] };
    }
    let entry = cache.get(machine.id);
    if (!entry || fresh || Date.now() - entry.at > MAX_AGE_MS) {
      const job = refresh(machine);
      if (!entry || fresh) {
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, FIRST_LOOK_MS); });
        entry = await Promise.race([job, late]) || entry;
        clearTimeout(timer);
      }
    }
    return {
      ready: entry?.ready ?? false,
      sessions: (entry?.sessions || []).map(({ label, url }) => ({ label, url, ...(label === FLEET_SESSION && { fleet: true }) })),
    };
  }

  async function findOrCreate(machine) {
    const server = rexServerArgs(machine.rex);
    const unreachable = () => new Error(`Rex isn't answering on ${machine.name || machine.id}.`);
    let sessions;
    try {
      sessions = parseSessions(await exec([...server, 'ls', '--json']));
    } catch {
      throw unreachable();
    }
    const existing = sessions.find((s) => s.label === FLEET_SESSION);
    if (existing) return existing.url;
    // A local session would start in the Hub's own folder; remote ones already start in the home folder.
    const cwd = server.length ? [] : ['--cwd', os.homedir()];
    let url;
    try {
      url = sessionLink(JSON.parse(await exec([...server, 'new', FLEET_SESSION, ...cwd, '--json'])).session_id);
    } catch {
      throw unreachable();
    }
    if (!url) throw new Error('Rex returned an unknown session ID.');
    return url;
  }

  /** The rex:// link of the machine's "fleet" session, creating it if needed. */
  function open(machine) {
    if (!rexServerArgs(machine.rex)) return Promise.reject(new Error('Terminal is not set up for this machine.'));
    if (!opening.has(machine.id)) {
      opening.set(machine.id, findOrCreate(machine).finally(() => {
        opening.delete(machine.id);
        cache.delete(machine.id);
      }));
    }
    return opening.get(machine.id);
  }

  /** The ID of the machine's "fleet" session, or null when it has none. */
  async function find(machine) {
    const server = rexServerArgs(machine.rex);
    if (!server) return null;
    return parseSessions(await exec([...server, 'ls', '--json'])).find((s) => s.label === FLEET_SESSION)?.id || null;
  }

  /** Runs a method of the session's focused terminal. What was typed goes through stdin, so it never shows in a process list. */
  async function call(machine, sessionId, method, args = {}) {
    const server = rexServerArgs(machine.rex)[1];
    // This Mac's own server only has a socket the CLI knows, and ssh:// needs the CLI too.
    if (/^https?:/.test(server || '') && !(cliUntil.get(server) > Date.now())) {
      try {
        return await connections.call(server, sessionId, method, args);
      } catch (err) {
        if (!(err instanceof NotConnected)) throw err;
        cliUntil.set(server, Date.now() + RECONNECT_MS);
      }
    }
    return JSON.parse(await exec([...rexServerArgs(machine.rex), 'block', 'call', '-s', sessionId, method, '-'], JSON.stringify(args)));
  }

  function reset(machine) {
    if (machine?.id) cache.delete(machine.id);
    const server = rexServerArgs(machine?.rex)?.[1];
    if (server) {
      cliUntil.delete(server);
      connections.reset?.(server);
    }
  }

  async function remove(machine, sessionId) {
    await exec([...rexServerArgs(machine.rex), 'kill', sessionId]);
    await inFlight.get(machine.id); // a list asked for earlier still has it
    cache.delete(machine.id);
  }

  return { view, open, find, call, remove, reset };
}
