// One open connection to another machine's Rex server, for the terminal inside Fleet. Starting the `rex` CLI
// for every key costs about 90 ms, most of it setting up a new connection; a call on an open one takes about 5 ms.
//
// It speaks the CLI's own protocol, rex.control.v1: JSON messages over a WebSocket, with the methods that
// `rex api list` shows. Rex may change it, so terminals.mjs uses the CLI when connecting fails.
const CONNECT_TIMEOUT_MS = 4000;
const CALL_TIMEOUT_MS = 6000;
const IDLE_MS = 20_000;
const FOCUS_MAX_AGE_MS = 1000;
const API_REVISION = 69;

/** Thrown when nothing was sent, so the caller may safely try another way. */
export class NotConnected extends Error {}

/** Connects to `server`, an http(s) address, and attaches to the session. */
async function connect(server, sessionId) {
  const url = new URL('/api/control', server);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  const ws = new WebSocket(url, ['rex.control.v1']);
  const pending = new Map(); // request id -> { resolve, reject, timer }
  let next = 0;
  let welcomed;
  let failed;
  const welcome = new Promise((resolve, reject) => { welcomed = resolve; failed = reject; });
  const conn = { closed: false, block: null, blockAt: 0 };

  conn.close = (reason = 'The connection to Rex closed.') => {
    if (conn.closed) return;
    conn.closed = true;
    clearTimeout(conn.idle);
    failed(new Error(reason));
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error(reason)); }
    pending.clear();
    try { ws.close(); } catch {}
  };
  conn.request = (method, payload) => new Promise((resolve, reject) => {
    if (conn.closed) return reject(new Error('The connection to Rex closed.'));
    const id = `fleet-${next += 1}`;
    // An unanswered call means the machine is gone, perhaps asleep.
    const timer = setTimeout(() => conn.close('Rex stopped answering.'), CALL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ type: 'request', id, method, payload }));
    } catch (err) {
      conn.close(err?.message || 'The connection to Rex closed.');
    }
  });

  ws.onopen = () => {
    try {
      ws.send(JSON.stringify({
        type: 'hello', client: { kind: 'cli', platform: process.platform === 'darwin' ? 'macos' : process.platform, name: 'fleet', version: '1' }, api_revision: API_REVISION,
      }));
    } catch (err) {
      conn.close(err?.message || 'The connection to Rex closed.');
    }
  };
  ws.onerror = () => conn.close();
  ws.onclose = () => conn.close();
  ws.onmessage = ({ data }) => {
    let message;
    try { message = JSON.parse(data); } catch { return conn.close('Rex sent something unknown.'); }
    if (message.type === 'welcome') return welcomed();
    if (message.type === 'error' && !message.id) return conn.close(String(message.message || message.error?.message || 'Rex refused the connection.'));
    const call = message.type === 'response' && pending.get(message.id);
    if (!call) return; // events, which Fleet doesn't use
    pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) call.reject(Object.assign(new Error(String(message.error.message)), { code: message.error.code }));
    else call.resolve(message.payload ?? {});
  };

  const timer = setTimeout(() => conn.close('Rex took too long to connect.'), CONNECT_TIMEOUT_MS);
  try {
    await welcome;
    await conn.request('session.attach', { session_id: sessionId });
  } catch (err) {
    conn.close();
    throw new NotConnected(err.message);
  } finally {
    clearTimeout(timer);
  }
  return conn;
}

/** `call(server, sessionId, method, args)` runs a method of the session's focused terminal, connecting when needed. */
export function createRexConnections() {
  const open = new Map(); // server + session -> Promise of a connection

  function connection(server, sessionId) {
    const key = `${server} ${sessionId}`;
    let job = open.get(key);
    if (!job) {
      job = connect(server, sessionId);
      open.set(key, job);
      job.catch(() => { if (open.get(key) === job) open.delete(key); });
    }
    return job.then((conn) => {
      if (!conn.closed) return conn;
      if (open.get(key) === job) open.delete(key);
      return connection(server, sessionId);
    });
  }

  /** The focused terminal can change while the session is open in the Rex app. */
  async function focusedBlock(conn, sessionId) {
    if (conn.block && Date.now() - conn.blockAt < FOCUS_MAX_AGE_MS) return conn.block;
    const { results } = await conn.request('target.resolve', { kinds: ['block'], queries: [''], scope: { session: sessionId } });
    const [found] = results || [];
    if (!found?.target?.block_id) throw new Error(found?.reason || 'The session has no terminal.');
    conn.block = found.target.block_id;
    conn.blockAt = Date.now();
    return conn.block;
  }

  async function call(server, sessionId, method, args = {}) {
    const conn = await connection(server, sessionId);
    clearTimeout(conn.idle);
    conn.idle = setTimeout(() => conn.close(), IDLE_MS);
    conn.idle.unref();
    const run = async () => conn.request('block.method', { session_id: sessionId, block_id: await focusedBlock(conn, sessionId), method, args });
    try {
      return await run();
    } catch (err) {
      // That terminal was closed, so nothing happened. Use the one that has the focus now.
      if (err.code !== 'not_found') throw err;
      conn.block = null;
      return run();
    }
  }

  function reset(server) {
    const prefix = server ? `${server} ` : '';
    for (const [key, job] of [...open.entries()]) {
      if (prefix && !key.startsWith(prefix)) continue;
      open.delete(key);
      job.then((conn) => conn.close('Refreshing connection.')).catch(() => {});
    }
  }

  return { call, reset };
}
