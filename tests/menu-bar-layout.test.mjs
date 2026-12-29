import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

async function freePort() {
  const srv = http.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  return port;
}

test('the menu bar app gets its saved layout, and still every machine and service', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-menu-bar-'));
  const agent = http.createServer((req, res) => res.end(JSON.stringify({ agentVersion: 3, mode: 'Normal', sys: { cpuPct: 3, topProcs: [], processes: [] } })));
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  const agentUrl = `http://127.0.0.1:${agent.address().port}`;
  const service = (id, category) => ({ id, name: id, machineId: 'pc', category, icon: 'server', url: agentUrl, probe: { type: 'http', url: agentUrl } });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: ['pc', 'pc2'].map((id) => ({ id, type: 'remote-win', name: id, agentUrl })),
    services: [service('alpha', 'service'), service('beta', 'service'), service('mesh', 'network')],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const stream = new AbortController();
  t.after(async () => {
    stream.abort();
    hub.kill();
    if (hub.exitCode === null && hub.signalCode === null) await once(hub, 'exit');
    agent.closeAllConnections();
    agent.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const get = (headers = {}) => fetch(`${base}/api/fleet?view=compact`, { headers });
  const save = async (body) => {
    const res = await fetch(`${base}/api/layout`, { method: 'POST', headers: { 'X-Fleet-Action': '1' }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
  };
  const ids = (data) => [data.machines, data.fleetServices].map((list) => list.map((it) => it.id));

  const first = await get();
  const before = await first.json();
  const etag = first.headers.get('etag');
  assert.equal('menuBar' in before, false);

  // Arranging the web pages doesn't concern the app.
  await save({ surface: 'overview', hidden: ['network'] });
  assert.equal((await get({ 'If-None-Match': etag })).status, 304);

  const events = (await fetch(`${base}/api/fleet/events?view=compact`, { signal: stream.signal })).body.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  const nextLayout = async (wanted) => {
    while (!wanted(received)) {
      const { value, done } = await events.read();
      assert.equal(done, false, 'the stream ended early');
      received += value;
    }
  };
  await nextLayout((text) => text.includes('event: fleet'));

  await save({ surface: 'menubar', order: ['services', 'machines'], hidden: ['network'], options: { hideOff: true } });
  await save({ surface: 'menubar-machines', order: ['pc2', 'pc'], hidden: ['pc'] });
  await save({ surface: 'menubar-cards', options: { picture: 'large', metrics: false } });
  await save({ surface: 'menubar-services', hidden: ['beta'] });
  await save({ surface: 'menubar-network', order: ['mesh'] });
  const res = await get({ 'If-None-Match': etag });
  assert.equal(res.status, 200, 'a new layout must not look unchanged to the app');
  const after = await res.json();
  assert.deepEqual(after.menuBar, {
    sections: { order: ['services', 'machines'], hidden: ['network'], options: { hideOff: true } },
    machines: { order: ['pc2', 'pc'], hidden: ['pc'] },
    cards: { order: [], hidden: [], options: { picture: 'large', metrics: false } },
    services: { order: [], hidden: ['beta'] },
    network: { order: ['mesh'], hidden: [] },
  });
  assert.deepEqual(ids(after), ids(before));
  await nextLayout((text) => text.includes('"network":{"order":["mesh"]'));

  for (const surface of ['menubar', 'menubar-machines', 'menubar-cards', 'menubar-services', 'menubar-network']) await save({ surface });
  assert.equal('menuBar' in await (await get()).json(), false);
});
