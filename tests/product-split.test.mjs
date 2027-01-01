import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { buildEffectiveServiceSpecs } from '../hub/services/registry.mjs';
import { machineHasEnergyModes, resolveLabs } from '../hub/labs.mjs';
import { validateServiceConfig } from '../hub/services/schema.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-split-'));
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

async function startHub(t, config, extraEnv = {}) {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env,
      FLEET_CONFIG: configPath,
      FLEET_PREFS: path.join(dir, 'prefs.json'),
      FLEET_DROP_DIR: path.join(dir, 'drop'),
      FLEET_PORT: String(port),
      FLEET_UPDATE_APP: extraEnv.FLEET_UPDATE_APP || path.join(dir, 'missing-update-app'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');
  return { dir, port, base: `http://127.0.0.1:${port}` };
}

const lumex = { id: 'lumex', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' };
const localAi = { id: 'local-ai', name: 'Local AI', machineId: 'pc', icon: 'sparkles', adapter: 'local-ai' };

test('Lumex is not attached to a Windows machine unless config names it', () => {
  const machines = [{ id: 'pc', type: 'remote-win', name: 'PC' }];
  assert.deepEqual(buildEffectiveServiceSpecs({ machines }).specs, []);
  const listed = buildEffectiveServiceSpecs({ machines, services: [lumex] }).specs;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].adapter, 'lumex');
  const legacy = buildEffectiveServiceSpecs({
    machines: [{ id: 'pc', type: 'remote-win', lumexUrl: 'https://lumex.example.com' }],
  }).specs;
  assert.equal(legacy[0].id, 'pc:lumex-browser');
  assert.equal(validateServiceConfig({ id: 'pc:lumex-browser', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' }).id, 'pc:lumex-browser');
});

test('Labs stay off when the labs block turns them off, and omitted labs keep this install working', (t) => {
  const updateApp = path.join(tempDir(t), 'update-app');
  fs.writeFileSync(updateApp, '');
  assert.deepEqual(resolveLabs({ labs: { accounts: false, updates: false, t3: false, cloud: false }, t3: { repo: 'owner/root' }, cloud: { railway: {} } }, { updateAppPath: updateApp }), {
    accounts: false, updates: false, t3: false, cloud: false,
  });
  assert.deepEqual(resolveLabs({ labs: { accounts: true, updates: true, t3: true, cloud: true } }), {
    accounts: true, updates: true, t3: true, cloud: true,
  });
  assert.deepEqual(resolveLabs({ t3: { repo: 'owner/root' }, cloud: { railway: {} } }, { updateAppPath: updateApp }), {
    accounts: true, updates: true, t3: true, cloud: true,
  });
  assert.deepEqual(resolveLabs({ labs: {} }), { accounts: false, updates: false, t3: false, cloud: false });
  assert.deepEqual(resolveLabs({ labs: { accounts: false, updates: false, t3: false, cloud: false } }, { saved: { accounts: true } }), {
    accounts: true, updates: false, t3: false, cloud: false,
  });
  assert.deepEqual(resolveLabs({ t3: { repo: 'owner/root' }, cloud: { railway: {} } }, { updateAppPath: updateApp, saved: { accounts: false, cloud: false } }), {
    accounts: false, updates: true, t3: true, cloud: false,
  });
  assert.equal(machineHasEnergyModes({ mode: 'RemoteLow' }), true);
  assert.equal(machineHasEnergyModes({ energyModes: false, mode: 'Normal' }), false);
  assert.equal(machineHasEnergyModes({}), false);
});

test('a fresh Hub hides Labs, Lumex, Local AI, WSL and energy modes until they are present', async (t) => {
  const agent = http.createServer((req, res) => {
    res.end(JSON.stringify({ agentVersion: 11, sys: { cpuPct: 3 }, localAi: null }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const { base } = await startHub(t, {
    machines: [
      { id: 'mac', type: 'local-mac', name: 'Mac' },
      { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: `http://127.0.0.1:${agent.address().port}` },
    ],
    t3: { repo: 'owner/root' },
    cloud: { railway: {} },
    labs: { accounts: false, updates: false, t3: false, cloud: false },
    services: [localAi],
  });

  const fleet = await (await fetch(`${base}/api/fleet?fresh=1`)).json();
  assert.deepEqual(fleet.labs, { accounts: false, updates: false, t3: false, cloud: false });
  assert.equal(fleet.fleetServices.some((s) => s.adapter === 'lumex' || s.id.includes('lumex') || s.name === 'Lumex'), false);
  assert.equal(fleet.fleetServices.some((s) => s.id === 'local-ai'), false);
  assert.equal(fleet.machines.find((m) => m.id === 'pc').wsl, null);
  assert.equal(fleet.machines.find((m) => m.id === 'pc').energyModes, false);
  assert.equal(fleet.machines.find((m) => m.id === 'mac').t3Url, undefined);
  assert.equal(fleet.machines.find((m) => m.id === 'pc').t3Url, undefined);
  assert.deepEqual(fleet.projects, []);
  assert.equal((await fetch(`${base}/api/accounts`)).status, 404);
  assert.deepEqual(await (await fetch(`${base}/api/updates`)).json(), { allowed: false });
  assert.equal((await fetch(`${base}/api/projects/x/launch`)).status, 404);
});

test('configured Lumex, Local AI, WSL, energy modes and Labs stay available', async (t) => {
  const updateApp = path.join(tempDir(t), 'update-app');
  fs.writeFileSync(updateApp, '#!/bin/sh\necho \'[]\'\n', { mode: 0o755 });
  const agent = http.createServer((req, res) => {
    res.end(JSON.stringify({
      agentVersion: 11,
      mode: 'RemoteLow',
      sys: { cpuPct: 4 },
      wsl: { distro: 'Ubuntu', running: true },
      localAi: { model: 'Qwen', ready: true, loaded: false },
      lumex: { appRunning: true, caddyRunning: true, gatewayRunning: true, browserListening: true, browserReady: true },
    }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const { base } = await startHub(t, {
    machines: [
      { id: 'mac', type: 'local-mac', name: 'Mac' },
      { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: `http://127.0.0.1:${agent.address().port}` },
    ],
    t3: { repo: 'owner/root' },
    cloud: { railway: {} },
    labs: { accounts: true, updates: true, t3: true, cloud: true },
    services: [lumex, localAi],
  }, { FLEET_UPDATE_APP: updateApp });

  const fleet = await (await fetch(`${base}/api/fleet?fresh=1`)).json();
  assert.deepEqual(fleet.labs, { accounts: true, updates: true, t3: true, cloud: true });
  assert.equal(fleet.fleetServices.find((s) => s.id === 'lumex')?.name, 'Lumex');
  assert.equal(fleet.fleetServices.find((s) => s.id === 'local-ai')?.name, 'Local AI');
  assert.equal(fleet.machines.find((m) => m.id === 'pc').wsl.distro, 'Ubuntu');
  assert.equal(fleet.machines.find((m) => m.id === 'pc').energyModes, true);
  assert.match(fleet.machines.find((m) => m.id === 'mac').t3Url, /^t3code:\/\/new\?/);
  assert.equal((await fetch(`${base}/api/accounts`)).status, 200);
  assert.equal((await (await fetch(`${base}/api/updates`)).json()).allowed, true);
});

test('this install keeps Lumex, Local AI, Updates, T3 and cloud when labs is omitted', async (t) => {
  const updateApp = path.join(tempDir(t), 'update-app');
  fs.writeFileSync(updateApp, '#!/bin/sh\necho \'[]\'\n', { mode: 0o755 });
  const agent = http.createServer((req, res) => {
    res.end(JSON.stringify({
      agentVersion: 11,
      mode: 'Normal',
      sys: { cpuPct: 2 },
      wsl: { distro: 'Ubuntu', running: false },
      localAi: null,
      lumex: { appRunning: false, browserReady: false },
    }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const { base } = await startHub(t, {
    machines: [
      { id: 'mac', type: 'local-mac', name: 'Mac' },
      { id: 'pc', type: 'remote-win', name: 'PC', lumexUrl: 'https://lumex.example.com', agentUrl: `http://127.0.0.1:${agent.address().port}` },
    ],
    t3: { repo: 'owner/root' },
    cloud: { railway: {} },
    services: [localAi],
  }, { FLEET_UPDATE_APP: updateApp });

  const fleet = await (await fetch(`${base}/api/fleet?fresh=1`)).json();
  assert.deepEqual(fleet.labs, { accounts: true, updates: true, t3: true, cloud: true });
  assert.equal(fleet.fleetServices.find((s) => s.id === 'pc:lumex-browser')?.name, 'Lumex');
  assert.equal(fleet.fleetServices.find((s) => s.id === 'local-ai')?.name, 'Local AI');
  assert.match(fleet.machines.find((m) => m.id === 'pc').t3Url, /^t3code:\/\/new\?/);
  assert.equal((await fetch(`${base}/api/accounts`)).status, 200);
  assert.equal((await (await fetch(`${base}/api/updates`)).json()).allowed, true);
});

test('the example config leaves Labs off', () => {
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example.labs, { accounts: false, updates: false, t3: false, cloud: false });
  assert.equal(example.machines.every((m) => m.type === 'local-mac'), true);
  assert.equal(example.t3, undefined);
  assert.equal(example.cloud, undefined);
});
