// Login shell for Fleet's machine-page terminal. The agent already answers only this Mac and files.json,
// so a shell is never offered to the LAN. Input is written to the shell and never logged.
import os from 'node:os';
import { spawnLoginShell } from './terminal-pty.mjs';

const MAX_BUFFER = 900_000;
const DEFAULT_SIZE = { columns: 80, rows: 24 };

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limit) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Invalid JSON body.')); }
    });
    req.on('error', reject);
  });
}

export function createAgentTerminal({ spawnShell = spawnLoginShell, home = os.homedir() } = {}) {
  let session = null;

  function start() {
    if (session?.alive) return session;
    const chunks = [];
    let bytes = 0;
    let seq = 0;
    const current = {
      alive: true,
      seq: 0,
      size: { ...DEFAULT_SIZE },
      home,
      read(after) {
        const from = Number.isInteger(after) ? after : 0;
        const slice = chunks.filter((c) => c.seq > from);
        return {
          running: current.alive,
          seq: current.seq,
          home: current.home,
          columns: current.size.columns,
          rows: current.size.rows,
          data: Buffer.concat(slice.map((c) => c.buf)).toString('base64'),
        };
      },
    };
    current.proc = spawnShell({
      ...DEFAULT_SIZE,
      cwd: home,
      onData: (chunk) => {
        const buf = Buffer.from(chunk);
        seq += 1;
        current.seq = seq;
        chunks.push({ seq, buf });
        bytes += buf.length;
        while (bytes > MAX_BUFFER && chunks.length > 1) {
          bytes -= chunks[0].buf.length;
          chunks.shift();
        }
      },
      onExit: () => { current.alive = false; },
    });
    session = current;
    return current;
  }

  function stop() {
    if (!session) return;
    session.alive = false;
    session.proc?.kill();
    session = null;
  }

  async function handle(req, res) {
    const [urlPath, query = ''] = (req.url || '/').split('?');
    if (urlPath !== '/api/terminal' && urlPath !== '/api/terminal/output') return false;
    if (req.headers['x-fleet-action'] !== '1') {
      req.resume();
      sendJson(res, 403, { error: 'Missing X-Fleet-Action header.' });
      return true;
    }

    if (req.method === 'GET' && urlPath === '/api/terminal/output') {
      if (!session) {
        sendJson(res, 404, { error: 'The terminal is closed.' });
        return true;
      }
      const after = Number(new URLSearchParams(query).get('after') || 0);
      sendJson(res, 200, session.read(after));
      return true;
    }

    if (req.method === 'GET' && urlPath === '/api/terminal') {
      sendJson(res, 200, { running: Boolean(session?.alive), home });
      return true;
    }

    if (req.method !== 'POST' || urlPath !== '/api/terminal') {
      sendJson(res, 405, { error: 'Wrong method.' });
      return true;
    }

    let body;
    try { body = await readJsonBody(req); } catch (err) {
      sendJson(res, 400, { error: err.message });
      return true;
    }

    try {
      if (body?.action === 'start') {
        const started = start();
        sendJson(res, 200, { ok: true, home: started.home, columns: started.size.columns, rows: started.size.rows });
        return true;
      }
      if (body?.action === 'stop') {
        stop();
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (!session?.alive) {
        sendJson(res, 404, { error: 'The terminal is closed.' });
        return true;
      }
      if (body?.action === 'write') {
        if (typeof body.data !== 'string') {
          sendJson(res, 400, { error: 'Nothing to type.' });
          return true;
        }
        session.proc.write(Buffer.from(body.data, 'base64'));
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (body?.action === 'resize') {
        const columns = Number(body.size?.columns);
        const rows = Number(body.size?.rows);
        if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 20 || columns > 500 || rows < 5 || rows > 200) {
          sendJson(res, 400, { error: 'Unknown terminal size.' });
          return true;
        }
        session.size = { columns, rows };
        session.proc.resize(columns, rows);
        sendJson(res, 200, { ok: true });
        return true;
      }
      sendJson(res, 400, { error: 'Unknown terminal action.' });
    } catch {
      sendJson(res, 500, { error: 'The terminal failed.' });
    }
    return true;
  }

  return { handle, start, stop, get running() { return Boolean(session?.alive); } };
}
