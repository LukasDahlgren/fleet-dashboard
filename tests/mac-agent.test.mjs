import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { canShell, createTerminals } from '../hub/terminals.mjs';
import { canEnableScreen } from '../hub/screen-setup.mjs';
import { createAgentTerminal } from '../agent-mac/terminal.mjs';

const require = createRequire(import.meta.url);
const agentFiles = require('../agent-mac/files.js');

const AGENT = fileURLToPath(new URL('../agent-mac/server.mjs', import.meta.url));
const HUB = fileURLToPath(new URL('../hub/server.mjs', import.meta.url));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-mac-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function freePort() {
  const srv = http.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  await once(srv, 'close');
  return port;
}

async function waitForOutput(child, pattern, ms = 8000) {
  let out = '';
  const onData = (chunk) => { out += chunk; };
  child.stdout.on('data', onData);
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pattern.test(out)) {
      child.stdout.off('data', onData);
      return out;
    }
    if (child.exitCode !== null) throw new Error(`process exited ${child.exitCode}: ${out}`);
    await new Promise((r) => setTimeout(r, 30));
  }
  child.stdout.off('data', onData);
  throw new Error(`timed out waiting for ${pattern}: ${out}`);
}

async function startAgent(t, extraEnv = {}) {
  const dir = extraEnv.dir || tempDir(t);
  const port = await freePort();
  const settingsFile = path.join(dir, 'files.json');
  if (!fs.existsSync(settingsFile)) fs.writeFileSync(settingsFile, JSON.stringify({ devices: [] }));
  const child = spawn(process.execPath, [AGENT, '--local'], {
    env: {
      ...process.env,
      MAC_AGENT_PORT: String(port),
      FLEET_AGENT_FILES: settingsFile,
      FLEET_SLEEP_DRY_RUN: '1',
      ...extraEnv.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  await waitForOutput(child, /listening on http:\/\/127\.0\.0\.1:/);
  return { child, port, dir, settingsFile, base: `http://127.0.0.1:${port}` };
}

async function startHub(t, machines, extra = {}) {
  const dir = extra.dir || tempDir(t);
  const port = await freePort();
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines,
    ...(extra.terminal !== undefined ? { terminal: extra.terminal } : {}),
    ...(extra.files !== undefined ? { files: extra.files } : {}),
  }));
  const hub = spawn(process.execPath, [HUB, '--local'], {
    env: {
      ...process.env,
      FLEET_CONFIG: configPath,
      FLEET_PREFS: path.join(dir, 'prefs.json'),
      FLEET_DROP_DIR: path.join(dir, 'drop'),
      FLEET_SCREEN: path.join(dir, 'screen.json'),
      FLEET_PORT: String(port),
      FLEET_SLEEP_DRY_RUN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => hub.kill());
  await waitForOutput(hub, /Listening on http:\/\/127\.0\.0\.1:/);
  return { hub, port, dir, base: `http://127.0.0.1:${port}` };
}

test('Mac agent files use the same allowlist model as the Windows agent', (t) => {
  const dir = tempDir(t);
  const settingsFile = path.join(dir, 'files.json');
  const guard = agentFiles.createAgentGuard({ settingsFile, own: ['127.0.0.1', '100.64.0.5'] });
  const from = (remoteAddress, host = '100.64.0.5:8787') => guard({ socket: { remoteAddress }, headers: { host } });
  assert.equal(from('100.64.0.5'), null);
  assert.match(from('100.64.0.1'), /files\.json/);
  fs.writeFileSync(settingsFile, '{ "devices": ["100.64.0.1"] }');
  assert.equal(from('100.64.0.1'), null);
  assert.equal(from('100.64.0.1', 'laptop.x.ts.net:8787'), null);
  assert.match(from('100.64.0.9'), /files\.json/);
  assert.match(from('100.64.0.1', 'evil.example:8787'), /Wrong address/);
});

test('Mac agent --local binds loopback, reports status, and refuses a missing action header on the terminal', async (t) => {
  const { base, port } = await startAgent(t);
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.kind, 'mac');
  assert.equal(status.online, true);
  assert.equal(typeof status.cpuPct, 'number');
  assert.equal(typeof status.keepAwake, 'boolean');
  const local = await (await fetch(`${base}/api/local-mac`)).json();
  assert.equal(local.kind, 'mac');

  const refused = await fetch(`${base}/api/terminal`, { method: 'POST', body: '{"action":"start"}' });
  assert.equal(refused.status, 403);

  const apps = await (await fetch(`${base}/api/apps`)).json();
  assert.equal(Array.isArray(apps.apps), true);

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  }).catch((err) => err);
  server.close();
});

test('Mac agent terminal starts a login shell without Rex', async (t) => {
  const writes = [];
  const terminal = createAgentTerminal({
    spawnShell: ({ onData }) => {
      queueMicrotask(() => onData(Buffer.from('prompt$ ')));
      return { write: (data) => writes.push(Buffer.from(data).toString()), resize() {}, kill() {} };
    },
  });
  t.after(() => terminal.stop());
  const server = http.createServer((req, res) => { void terminal.handle(req, res).then((handled) => { if (!handled) { res.writeHead(404); res.end(); } }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const start = await fetch(`${base}/api/terminal`, { method: 'POST', headers: { 'X-Fleet-Action': '1', 'Content-Type': 'application/json' }, body: '{"action":"start"}' });
  assert.equal(start.status, 200);
  await fetch(`${base}/api/terminal`, { method: 'POST', headers: { 'X-Fleet-Action': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'write', data: Buffer.from('pwd\r').toString('base64') }) });
  assert.equal(writes.join(''), 'pwd\r');
  const out = await (await fetch(`${base}/api/terminal/output?after=0`, { headers: { 'X-Fleet-Action': '1' } })).json();
  assert.equal(Buffer.from(out.data, 'base64').toString().includes('prompt$'), true);
});

test('Hub talks to a remote Mac agent for status, files, apps, terminal, power and Screen', async (t) => {
  const agent = await startAgent(t);
  const home = path.join(agent.dir, 'home');
  fs.mkdirSync(path.join(home, 'Documents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'Documents', 'note.md'), '# Hi');
  fs.writeFileSync(agent.settingsFile, JSON.stringify({
    devices: [],
    roots: [{ id: 'documents', label: 'Documents', path: path.join(home, 'Documents') }],
  }));

  const machines = [
    { id: 'mac', type: 'local-mac', name: 'Mac' },
    { id: 'laptop', type: 'remote-mac', name: 'Laptop', agentUrl: agent.base },
    { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: 'http://127.0.0.1:9' },
  ];

  const closed = await startHub(t, machines);
  const fleetOff = await (await fetch(`${closed.base}/api/fleet?fresh=1`)).json();
  const laptopOff = fleetOff.machines.find((m) => m.id === 'laptop');
  assert.equal(laptopOff.online, true);
  assert.equal(laptopOff.kind, 'mac');
  assert.equal(laptopOff.terminal, undefined);
  assert.equal(laptopOff.screenCanEnable, true);
  assert.equal((await fetch(`${closed.base}/api/machines/laptop/terminal`)).status, 403);

  const hub = await startHub(t, machines, { terminal: { devices: [] }, files: { devices: ['100.64.0.2'] } });
  let fleet;
  for (let i = 0; i < 20; i += 1) {
    fleet = await (await fetch(`${hub.base}/api/fleet?fresh=1`)).json();
    if (fleet.machines.find((m) => m.id === 'laptop')?.online) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const laptop = fleet.machines.find((m) => m.id === 'laptop');
  const mac = fleet.machines.find((m) => m.id === 'mac');
  const pc = fleet.machines.find((m) => m.id === 'pc');
  assert.equal(laptop.online, true);
  assert.equal(laptop.terminal.ready, true);
  assert.equal(laptop.screenCanEnable, true);
  assert.equal(Array.isArray(laptop.apps), true);
  assert.equal(mac.online, true);
  assert.equal(pc.online, false);

  const listed = await (await fetch(`${hub.base}/api/machines/laptop/apps`)).json();
  assert.equal(Array.isArray(listed.apps), true);

  const files = await (await fetch(`${hub.base}/api/machines/laptop/files`)).json();
  assert.deepEqual(files.roots, [{ id: 'documents', label: 'Documents' }]);
  const note = await fetch(`${hub.base}/api/machines/laptop/files/content?root=documents&path=note.md`);
  assert.equal(note.status, 200);
  assert.equal(await note.text(), '# Hi');

  const headers = { 'X-Fleet-Action': '1', 'Content-Type': 'application/json' };
  const opened = await fetch(`${hub.base}/api/machines/laptop/action`, { method: 'POST', headers, body: JSON.stringify({ action: 'terminal-open' }) });
  assert.equal(opened.status, 200);
  const typed = await fetch(`${hub.base}/api/machines/laptop/terminal`, {
    method: 'POST', headers, body: JSON.stringify({ parts: [{ text: 'echo FLEET_MAC_AGENT_OK' }, { key: 'enter' }] }),
  });
  assert.equal(typed.status, 200);

  const awake = await fetch(`${hub.base}/api/machines/laptop/action`, { method: 'POST', headers, body: JSON.stringify({ action: 'keep-awake', enabled: true }) });
  assert.equal(awake.status, 200);
  const slept = await fetch(`${hub.base}/api/machines/laptop/action`, { method: 'POST', headers, body: JSON.stringify({ action: 'sleep' }) });
  assert.equal(slept.status, 200);

  if (process.platform !== 'darwin') {
    const screen = await fetch(`${hub.base}/api/machines/laptop/action`, { method: 'POST', headers, body: JSON.stringify({ action: 'screen-enable' }) });
    assert.equal(screen.status, 502);
  }
});

test('Hub still polls a remote Mac that only serves /api/local-mac', async (t) => {
  const agent = http.createServer((req, res) => {
    if ((req.url || '').startsWith('/api/local-mac')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', kind: 'mac', name: 'Mini', online: true, modelId: 'Mac16,10', keepAwake: false }));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  }).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.close(); agent.closeAllConnections(); });

  const hub = await startHub(t, [
    { id: 'mac', type: 'local-mac', name: 'Mac' },
    { id: 'mini', type: 'remote-mac', name: 'Mini', agentUrl: `http://127.0.0.1:${agent.address().port}` },
  ]);
  let mini;
  for (let i = 0; i < 20; i += 1) {
    const fleet = await (await fetch(`${hub.base}/api/fleet?fresh=1`)).json();
    mini = fleet.machines.find((m) => m.id === 'mini');
    if (mini?.online) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(mini.online, true);
  assert.equal(mini.kind, 'mac');
});

test('remote-mac can use a shell and Screen, same as the Hub Mac and a Windows PC', () => {
  assert.equal(canShell({ type: 'remote-mac' }), true);
  assert.equal(canEnableScreen({ type: 'remote-mac' }), true);
  assert.equal(canShell({ type: 'local-mac' }), true);
  assert.equal(canShell({ type: 'remote-win' }), true);
});

test('Hub terminal for a remote Mac uses the agent start, type, output and stop routes', async (t) => {
  const calls = [];
  let output = Buffer.from('prompt$ ');
  let running = false;
  const fetchAgent = async (url, { method = 'GET', body } = {}) => {
    calls.push({ url, method, body });
    if (url.endsWith('/api/terminal') && body?.action === 'start') {
      running = true;
      return { ok: true, status: 200, data: { ok: true, home: '/Users/me', columns: 80, rows: 24 } };
    }
    if (url.includes('/api/terminal/output')) {
      return { ok: true, status: 200, data: { running, seq: 1, home: '/Users/me', columns: 80, rows: 24, data: output.toString('base64') } };
    }
    if (body?.action === 'write') {
      output = Buffer.concat([output, Buffer.from(body.data, 'base64'), Buffer.from('\r\nhello-from-mac')]);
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
  const laptop = { id: 'laptop', type: 'remote-mac', name: 'Laptop', agentUrl: 'http://100.64.0.5:8787' };
  assert.equal(await terminals.open(laptop), null);
  await terminals.type(laptop, [{ text: 'echo hello-from-mac' }, { key: 'enter' }]);
  const snap = await terminals.snapshot(laptop);
  const text = snap.lines.map((line) => line.map((run) => run[0]).join('')).join('\n');
  assert.match(text, /hello-from-mac/);
  await terminals.remove(laptop);
  assert.equal(calls.some((c) => c.body?.action === 'stop'), true);
});
