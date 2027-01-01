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
  await once(srv, 'close');
  return port;
}

test('a fresh install starts from the example config, can add a service, and serves the UI', async (t) => {
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.equal(example.machines[0].name, 'Mac');
  assert.equal(example.machines[1].name, 'Windows PC');
  assert.equal(JSON.stringify(example).includes('M1 Pro'), false);
  assert.equal(JSON.stringify(example).includes('RTX 3070'), false);
  assert.equal(JSON.stringify(example).includes('lumex'), false);
  assert.deepEqual(example.labs, { accounts: false, updates: false, t3: false, cloud: false });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-fresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  assert.notEqual(port, 8788);
  example.port = port;
  example.services.push({
    id: 'hub-health',
    name: 'Hub health',
    machineId: 'mac',
    icon: 'server',
    probes: [{ type: 'http', url: `http://127.0.0.1:${port}/api/health`, expectStatus: 200, timeoutMs: 1500 }],
  });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(example, null, 2));

  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env,
      FLEET_CONFIG: configPath,
      FLEET_PREFS: path.join(dir, 'prefs.json'),
      FLEET_DROP_DIR: path.join(dir, 'drop'),
      FLEET_SCREEN: path.join(dir, 'screen.json'),
      FLEET_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => hub.kill());
  let stderr = '';
  hub.stderr.on('data', (chunk) => { stderr += chunk; });
  await Promise.race([
    once(hub.stdout, 'data'),
    once(hub, 'exit').then(([code]) => { throw new Error(`Hub exited ${code}: ${stderr}`); }),
  ]);

  const ui = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(ui.status, 200);
  const html = await ui.text();
  assert.match(html, /Fleet/);

  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(health.status, 200);

  let fleet;
  for (let i = 0; i < 20; i += 1) {
    fleet = await (await fetch(`http://127.0.0.1:${port}/api/fleet?view=web&fresh=1`)).json();
    if (fleet.fleetServices?.some((s) => s.id === 'hub-health' && s.running)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const service = fleet.fleetServices.find((s) => s.id === 'hub-health');
  assert.ok(service, 'generic service is listed');
  assert.equal(service.name, 'Hub health');
  assert.equal(service.running, true);
  assert.equal(fleet.machines.some((m) => m.id === 'mac' && m.screenCanEnable), true);
  assert.deepEqual(fleet.labs, { accounts: false, updates: false, t3: false, cloud: false });
  assert.equal(fleet.fleetServices.some((s) => s.machineId === 'cloud' || s.adapter === 'lumex' || s.id === 'local-ai'), false);
});
