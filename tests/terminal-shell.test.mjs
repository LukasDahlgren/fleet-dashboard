import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createVtScreen, encodeInput } from '../hub/terminal-vt.mjs';
import { spawnLoginShell } from '../hub/terminal-pty.mjs';
import { createTerminals } from '../hub/terminals.mjs';
import { createLiveTerminals } from '../hub/terminal-live.mjs';
import { createAgentTerminal } from '../agent-win/terminal.js';
import { createAgentTerminal as createMacAgentTerminal } from '../agent-mac/terminal.mjs';
import { canShell } from '../hub/terminals.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-term-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function freePort() {
  const srv = http.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  return port;
}

const until = async (check, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(await check());
};

test('vt: types, colors, cursor, and erase', () => {
  const screen = createVtScreen({ columns: 20, rows: 5 });
  screen.write('hello\r\n\x1b[31mred\x1b[0m');
  const lines = screen.lines();
  assert.equal(lines[0][0][0], 'hello');
  assert.equal(lines[1][0][0], 'red');
  assert.equal(lines[1][0][1], 1);
  screen.write('\x1b[2K\r$ ');
  assert.equal(screen.lines().at(-1)[0][0].startsWith('$'), true);
});

test('vt: shrinking keeps the prompt at the top instead of under blank scrollback', () => {
  const screen = createVtScreen({ columns: 80, rows: 24 });
  screen.write('\x1b[1;38;2;237;237;237m~\x1b[0m \r\n\x1b[1;38;2;91;110;245m❯\x1b[0m ');
  const before = screen.lines().map((line) => line.map((run) => run[0]).join('').trimEnd());
  assert.deepEqual(before, ['~', '❯']);
  screen.resize(70, 17);
  const text = screen.lines().map((line) => line.map((run) => run[0]).join('').trimEnd());
  assert.deepEqual(text, ['~', '❯']);
  assert.equal(screen.cursor.y, 1);
});

test('vt: shrinking with the cursor at the bottom keeps that line on screen', () => {
  const screen = createVtScreen({ columns: 20, rows: 8 });
  screen.write('one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\neight');
  assert.equal(screen.cursor.y, 7);
  screen.resize(20, 5);
  const text = screen.lines().map((line) => line.map((run) => run[0]).join('').trimEnd());
  assert.equal(text.at(-1), 'eight');
  assert.equal(screen.cursor.y, 4);
  assert.equal(text.includes('one'), true);
});

test('vt: encodes keys without putting them in a log', () => {
  assert.equal(encodeInput([{ text: 'ls' }, { key: 'enter' }, { key: 'ctrl+c' }, { key: 'up' }]), 'ls\r\x03\x1b[A');
});

test('mac path: login shell starts without Rex and echoes a command', async (t) => {
  let out = '';
  const proc = spawnLoginShell({
    columns: 40,
    rows: 12,
    onData: (chunk) => { out += chunk.toString(); },
  });
  t.after(() => proc.kill());
  await until(() => out.length > 0);
  proc.write('echo FLEET_SHELL_OK\n');
  await until(() => out.includes('FLEET_SHELL_OK'));
  proc.resize(50, 14);
});

test('terminals: Mac shell does not need rex, and view is ready when online', async (t) => {
  const writes = [];
  const terminals = createTerminals({
    spawnShell: ({ onData }) => {
      queueMicrotask(() => onData(Buffer.from('prompt$ ')));
      return { write: (data) => writes.push(String(data)), resize() {}, kill() {} };
    },
  });
  t.after(() => terminals.close());
  const mac = { id: 'mac', type: 'local-mac', name: 'Mac' };
  assert.equal(await terminals.view({ id: 'x' }, { online: true }), undefined);
  assert.deepEqual(await terminals.view(mac, { online: false }), { ready: false, running: false, sessions: [] });
  assert.deepEqual(await terminals.view(mac, { online: true }), { ready: true, running: false, sessions: [] });
  assert.equal(await terminals.open(mac), null);
  assert.equal(await terminals.find(mac), 'shell:mac');
  await terminals.type(mac, [{ text: 'pwd' }, { key: 'enter' }]);
  assert.equal(writes.join(''), 'pwd\r');
  const snap = await terminals.snapshot(mac);
  assert.equal(snap.lines[0][0][0].startsWith('prompt'), true);
  assert.deepEqual(await terminals.view(mac, { online: true }), { ready: true, running: true, sessions: [] });
});

test('windows path: Hub talks to the agent for start, type, output and stop', async (t) => {
  const calls = [];
  let output = Buffer.from('PS C:\\Users\\me> ');
  let running = false;
  const fetchAgent = async (url, { method = 'GET', body } = {}) => {
    calls.push({ url, method, body });
    if (url.endsWith('/api/terminal') && body?.action === 'start') {
      running = true;
      return { ok: true, status: 200, data: { ok: true, home: 'C:\\Users\\me', columns: 80, rows: 24 } };
    }
    if (url.includes('/api/terminal/output')) {
      return { ok: true, status: 200, data: { running, seq: 1, home: 'C:\\Users\\me', columns: 80, rows: 24, data: output.toString('base64') } };
    }
    if (body?.action === 'write') {
      output = Buffer.concat([output, Buffer.from(body.data, 'base64'), Buffer.from('\r\nhello-from-pc')]);
      return { ok: true, status: 200, data: { ok: true } };
    }
    if (body?.action === 'resize' || body?.action === 'stop') {
      if (body.action === 'stop') running = false;
      return { ok: true, status: 200, data: { ok: true } };
    }
    return { ok: false, status: 404, data: { error: 'missing' } };
  };
  const terminals = createTerminals({ fetchAgent });
  t.after(() => terminals.close());
  const pc = { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: 'http://100.64.0.4:8787' };
  assert.equal(canShell(pc), true);
  assert.equal(canShell({ id: 'laptop', type: 'remote-mac', agentUrl: 'http://100.64.0.5:8787' }), true);
  assert.equal(await terminals.open(pc), null);
  await terminals.type(pc, [{ text: 'echo hello-from-pc' }, { key: 'enter' }]);
  const snap = await terminals.snapshot(pc);
  const text = snap.lines.map((line) => line.map((run) => run[0]).join('')).join('\n');
  assert.match(text, /hello-from-pc/);
  assert.equal(calls.some((c) => c.body?.action === 'start'), true);
  assert.equal(calls.some((c) => String(c.url).includes('/api/terminal/output')), true);
  assert.equal(calls.some((c) => c.body?.action === 'write'), true);
  await terminals.remove(pc);
  assert.equal(calls.some((c) => c.body?.action === 'stop'), true);
});

test('agent terminal: refuses missing action header, starts a fake shell, and never needs Rex', async (t) => {
  const writes = [];
  const terminal = createAgentTerminal({
    spawnShell: ({ onData }) => {
      queueMicrotask(() => onData(Buffer.from('PS> ')));
      return { write: (data) => writes.push(Buffer.from(data).toString()), resize() {}, kill() {} };
    },
  });
  t.after(() => terminal.stop());
  const server = http.createServer((req, res) => { void terminal.handle(req, res).then((handled) => { if (!handled) { res.writeHead(404); res.end(); } }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/api/terminal`, { method: 'POST', body: '{"action":"start"}' })).status, 403);
  const start = await fetch(`${base}/api/terminal`, { method: 'POST', headers: { 'X-Fleet-Action': '1', 'Content-Type': 'application/json' }, body: '{"action":"start"}' });
  assert.equal(start.status, 200);
  await fetch(`${base}/api/terminal`, { method: 'POST', headers: { 'X-Fleet-Action': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'write', data: Buffer.from('dir\r').toString('base64') }) });
  assert.equal(writes.join(''), 'dir\r');
  const out = await (await fetch(`${base}/api/terminal/output?after=0`, { headers: { 'X-Fleet-Action': '1' } })).json();
  assert.equal(Buffer.from(out.data, 'base64').toString().includes('PS>'), true);
});

test('Hub API: terminal stays off without config, refuses unlisted use, and Mac shell needs no Rex', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }] }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await (await fetch(`${base}/api/fleet`)).json()).machines[0].terminal, undefined);
  assert.deepEqual(await (await fetch(`${base}/api/terminal`)).json(), { allowed: false });
  assert.equal((await fetch(`${base}/api/machines/mac/terminal`)).status, 403);
  const open = (headers) => fetch(`${base}/api/machines/mac/action`, { method: 'POST', headers, body: JSON.stringify({ action: 'terminal-open' }) });
  assert.equal((await open({ 'X-Fleet-Action': '1' })).status, 403);

  hub.kill();
  await once(hub, 'exit');

  fs.writeFileSync(configPath, JSON.stringify({ machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }], terminal: { devices: [] } }));
  const port2 = await freePort();
  const hub2 = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port2) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub2.kill());
  await once(hub2.stdout, 'data');
  const base2 = `http://127.0.0.1:${port2}`;
  const fleet = await (await fetch(`${base2}/api/fleet`)).json();
  assert.equal(fleet.machines[0].terminal.ready, true);
  assert.equal(fleet.machines[0].rex, undefined);
  assert.deepEqual(await (await fetch(`${base2}/api/terminal`)).json(), { allowed: true });
  assert.equal((await fetch(`${base2}/api/machines/mac/action`, { method: 'POST', body: JSON.stringify({ action: 'terminal-open' }) })).status, 403);
  const started = await fetch(`${base2}/api/machines/mac/action`, { method: 'POST', headers: { 'X-Fleet-Action': '1' }, body: JSON.stringify({ action: 'terminal-open' }) });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).ok, true);

  const ac = new AbortController();
  const stream = await fetch(`${base2}/api/machines/mac/terminal`, { signal: ac.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  let buf = '';
  await until(async () => {
    const { value, done } = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({}), 200))]);
    if (done) return false;
    if (value) buf += Buffer.from(value).toString();
    return buf.includes('event: screen');
  }, 8000);
  ac.abort();

  const typed = await fetch(`${base2}/api/machines/mac/terminal`, {
    method: 'POST',
    headers: { 'X-Fleet-Action': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ parts: [{ text: 'echo FLEET_HUB_OK' }, { key: 'enter' }] }),
  });
  assert.equal(typed.status, 200);
});

test('live terminal: snapshot backend streams shell lines', async (t) => {
  const live = createLiveTerminals({
    find: async () => 'shell:mac',
    open: async () => {},
    remove: async () => {},
    snapshot: async () => ({ columns: 20, rows: 5, lines: [[['ok', null, null, 0]]], cwd: null, title: 'zsh', home: '/Users/me' }),
    type: async () => {},
    resize: async () => {},
  });
  t.after(() => live.close());
  const chunks = [];
  const handlers = {};
  const res = {
    writableLength: 0, destroyed: false, writableEnded: false,
    writeHead() {}, write: (s) => chunks.push(s), end(s) { if (s) chunks.push(s); this.writableEnded = true; handlers.close?.(); },
    on(ev, fn) { handlers[ev] = fn; },
  };
  assert.equal(await live.watch({ id: 'mac' }, {}, res), true);
  await until(() => chunks.some((c) => c.includes('ok')));
});
