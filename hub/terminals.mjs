// Machine-page terminal: a login shell on the Hub Mac, or PowerShell on the PC through its agent.
// Rex is optional. When a machine still has `rex` set, its sessions are listed so an "Open in Rex" link can appear.
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { NotConnected, createRexConnections } from './rex-connection.mjs';
import { createVtScreen, encodeInput } from './terminal-vt.mjs';
import { spawnLoginShell } from './terminal-pty.mjs';
import { checkInput, checkSize } from './terminal-live.mjs';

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
const DEFAULT_SIZE = { columns: 80, rows: 24 };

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

export function canShell(machine) {
  return machine?.type === 'local-mac' || machine?.type === 'remote-win' || machine?.type === 'remote-mac';
}

async function agentJson(url, { method = 'GET', body, timeoutMs = 8000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { Accept: 'application/json', 'X-Fleet-Action': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { ok: res.ok, status: res.status, data: json };
  } catch (err) {
    return { ok: false, status: 0, error: err?.name === 'AbortError' ? 'Timed out' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

function agentBase(machine) {
  if (!machine?.agentUrl) throw new Error('The agent is not set up.');
  return machine.agentUrl.replace(/\/+$/, '');
}

export function createTerminals({ rexPath, runRex, connections = createRexConnections(), spawnShell = spawnLoginShell, fetchAgent = agentJson } = {}) {
  const cliUntil = new Map();
  const cache = new Map();
  const inFlight = new Map();
  const opening = new Map();
  const shells = new Map(); // machine id -> local or remote shell session

  let resolvedBin;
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
    child.stdin?.on('error', () => {});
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

  async function rexSessions(machine, { online, fresh = false }) {
    if (!rexServerArgs(machine.rex) || !online) return [];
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
    return (entry?.sessions || []).map(({ label, url }) => ({ label, url, ...(label === FLEET_SESSION && { fleet: true }) }));
  }

  function localSession(machine) {
    return shells.get(machine.id);
  }

  function startLocal(machine) {
    const existing = shells.get(machine.id);
    if (existing?.alive) return existing;
    const screen = createVtScreen(DEFAULT_SIZE);
    const decoder = new TextDecoder('utf-8');
    const session = {
      id: `shell:${machine.id}`,
      kind: 'local',
      machine,
      screen,
      alive: true,
      home: os.homedir(),
      size: { ...DEFAULT_SIZE },
      proc: null,
    };
    session.proc = spawnShell({
      ...DEFAULT_SIZE,
      cwd: os.homedir(),
      onData: (chunk) => { screen.write(decoder.decode(chunk, { stream: true })); },
      onExit: () => { session.alive = false; },
    });
    shells.set(machine.id, session);
    return session;
  }

  async function startRemote(machine) {
    const existing = shells.get(machine.id);
    if (existing?.alive) return existing;
    const started = await fetchAgent(`${agentBase(machine)}/api/terminal`, { method: 'POST', body: { action: 'start' }, timeoutMs: 12_000 });
    if (!started.ok) {
      const message = started.data?.error || (started.status === 404 ? `Update the agent on ${machine.name || 'this machine'}.` : `${machine.name || machine.id} isn't answering.`);
      throw new Error(message);
    }
    const session = {
      id: `shell:${machine.id}`,
      kind: 'remote',
      machine,
      screen: createVtScreen(DEFAULT_SIZE),
      alive: true,
      home: started.data?.home || null,
      size: { columns: started.data?.columns || 80, rows: started.data?.rows || 24 },
      seq: 0,
    };
    shells.set(machine.id, session);
    return session;
  }

  async function pullRemote(session) {
    const reply = await fetchAgent(`${agentBase(session.machine)}/api/terminal/output?after=${session.seq}`, { timeoutMs: 8000 });
    if (!reply.ok) {
      session.alive = false;
      throw new Error(reply.data?.error || `${session.machine.name || session.machine.id} isn't answering.`);
    }
    const data = reply.data || {};
    if (data.home) session.home = data.home;
    if (data.columns && data.rows && (data.columns !== session.size.columns || data.rows !== session.size.rows)) {
      session.size = { columns: data.columns, rows: data.rows };
      session.screen.resize(data.columns, data.rows);
    }
    if (data.reset) session.screen.reset();
    if (data.data) session.screen.write(Buffer.from(data.data, 'base64').toString('utf8'));
    if (Number.isInteger(data.seq)) session.seq = data.seq;
    session.alive = data.running !== false;
    return session;
  }

  async function ensure(machine) {
    if (!canShell(machine)) throw new Error('Terminal is not set up for this machine.');
    if (machine.type === 'local-mac') return startLocal(machine);
    return startRemote(machine);
  }

  /** For the fleet status. Ready when the machine can run a shell; Rex is not required. */
  async function view(machine, { online, fresh = false }) {
    if (!canShell(machine)) return undefined;
    if (!online) {
      cache.delete(machine.id);
      return { ready: false, running: false, sessions: [] };
    }
    const sessions = await rexSessions(machine, { online, fresh });
    const shell = shells.get(machine.id);
    return { ready: true, running: Boolean(shell?.alive), sessions };
  }

  async function findOrCreateRex(machine) {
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

  /** Starts the machine's shell. If Rex is set up, also returns its session link for the Mac app. */
  function open(machine) {
    if (!canShell(machine)) return Promise.reject(new Error('Terminal is not set up for this machine.'));
    if (!opening.has(machine.id)) {
      opening.set(machine.id, (async () => {
        await ensure(machine);
        cache.delete(machine.id);
        if (!rexServerArgs(machine.rex)) return null;
        try { return await findOrCreateRex(machine); } catch { return null; }
      })().finally(() => opening.delete(machine.id)));
    }
    return opening.get(machine.id);
  }

  /** The ID of the running shell, or null when it has none. */
  async function find(machine) {
    const session = shells.get(machine.id);
    if (session?.alive) return session.id;
    if (session && !session.alive) shells.delete(machine.id);
    return null;
  }

  async function snapshot(machine) {
    const session = shells.get(machine.id);
    if (!session) throw new Error('The terminal is closed.');
    if (session.kind === 'remote') await pullRemote(session);
    if (!session.alive) throw new Error('The terminal closed.');
    const osc = session.screen.osc;
    return {
      columns: session.screen.columns,
      rows: session.screen.rows,
      lines: session.screen.lines(),
      cwd: osc.cwd,
      title: osc.title,
      home: session.home,
    };
  }

  async function type(machine, parts) {
    const session = await ensure(machine);
    const bytes = encodeInput(checkInput(parts));
    if (session.kind === 'local') {
      session.proc.write(bytes);
      return;
    }
    const reply = await fetchAgent(`${agentBase(machine)}/api/terminal`, {
      method: 'POST',
      body: { action: 'write', data: Buffer.from(bytes, 'utf8').toString('base64') },
      timeoutMs: 8000,
    });
    if (!reply.ok) throw new Error(reply.data?.error || 'The terminal is closed.');
  }

  async function resize(machine, size) {
    const next = checkSize(size);
    const session = shells.get(machine.id) || await ensure(machine);
    session.size = next;
    session.screen.resize(next.columns, next.rows);
    if (session.kind === 'local') {
      session.proc.resize(next.columns, next.rows);
      return;
    }
    const reply = await fetchAgent(`${agentBase(machine)}/api/terminal`, {
      method: 'POST',
      body: { action: 'resize', size: next },
      timeoutMs: 8000,
    });
    if (!reply.ok) throw new Error(reply.data?.error || 'The terminal is closed.');
  }

  async function call(machine, sessionId, method, args = {}) {
    // Kept so optional Rex connections can still be tested; the in-Fleet terminal uses snapshot/type/resize.
    const server = rexServerArgs(machine.rex)?.[1];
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

  async function remove(machine) {
    const session = shells.get(machine.id);
    shells.delete(machine.id);
    cache.delete(machine.id);
    if (!session) return;
    session.alive = false;
    if (session.kind === 'local') session.proc?.kill();
    else {
      await fetchAgent(`${agentBase(machine)}/api/terminal`, { method: 'POST', body: { action: 'stop' }, timeoutMs: 8000 }).catch(() => {});
    }
  }

  function close() {
    for (const machine of [...shells.values()].map((s) => s.machine)) void remove(machine);
  }

  return { view, open, find, call, remove, reset, snapshot, type, resize, close, canShell };
}
