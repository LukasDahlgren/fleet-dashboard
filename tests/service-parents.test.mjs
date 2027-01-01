import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { sanitizeServiceOutput, validateServiceConfig } from '../hub/services/schema.mjs';
import { createCloud, validateCloudConfig } from '../hub/cloud/index.mjs';
import { createPrefsStore } from '../hub/prefs.mjs';

async function freePort() {
  const srv = http.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  return port;
}

test('service schema validates optional parent and strips self-parent on output', () => {
  const svc = validateServiceConfig({
    id: 'lumex-sync',
    name: 'Lumex Sync',
    machineId: 'mac',
    parent: 'pc:lumex-browser',
    probe: { type: 'tcp', port: 47102 },
  });
  assert.equal(svc.parent, 'pc:lumex-browser');

  assert.throws(
    () => validateServiceConfig({ id: 'a', name: 'A', machineId: 'mac', parent: 'a', probe: { type: 'tcp', port: 80 } }),
    /own parent/
  );
  assert.throws(
    () => validateServiceConfig({ id: 'a', name: 'A', machineId: 'mac', parent: 'bad id!', probe: { type: 'tcp', port: 80 } }),
    /Invalid service "a"\.parent/
  );

  assert.equal(sanitizeServiceOutput({ id: 'sync', machineId: 'cloud', parentId: 'pc:lumex-browser' }).parentId, 'pc:lumex-browser');
  assert.equal('parentId' in sanitizeServiceOutput({ id: 'sync', machineId: 'cloud', parentId: 'sync' }), false);
  assert.equal('parentId' in sanitizeServiceOutput({ id: 'sync', machineId: 'cloud', parentId: 'bad id!' }), false);
});

test('cloud config validates parents and attaches parentId to cloud services and projects', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cloud-parent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfg = validateCloudConfig({
    railway: {},
    parents: { 'railway-lumex-sync': 'pc:lumex-browser' },
  });
  assert.deepEqual(cfg.parents, { 'railway-lumex-sync': 'pc:lumex-browser' });

  assert.throws(() => validateCloudConfig({ parents: 'nope' }), /config\.cloud\.parents/);
  assert.throws(() => validateCloudConfig({ parents: { a: 'a' } }), /own parent/);
  assert.throws(() => validateCloudConfig({ parents: { a: 'bad id!' } }), /Invalid config\.cloud\.parents\.a/);

  const cloud = createCloud({
    config: {
      railway: {},
      icons: { 'railway-lumex-sync': 'lumex' },
      parents: { 'railway-lumex-sync': 'pc:lumex-browser' },
    },
    dataDir: dir,
    providers: {
      railway: {
        id: 'railway',
        name: 'Railway',
        needsToken: false,
        async load() {
          return [{
            key: 'k1',
            name: 'Lumex Sync',
            group: 'Lumex',
            state: 'running',
            url: 'https://sync.example.com',
            parts: [],
          }];
        },
      },
    },
  });
  await cloud.refresh({ force: true });

  const svcs = cloud.services();
  assert.equal(svcs.length, 1);
  assert.equal(svcs[0].id, 'railway-lumex-sync');
  assert.equal(svcs[0].parentId, 'pc:lumex-browser');
  assert.equal(cloud.projects()[0].parentId, 'pc:lumex-browser');
});

test('hub passes parentId through both default and compact /api/fleet views', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-parent-hub-'));
  const agent = http.createServer((req, res) => res.end(JSON.stringify({ agentVersion: 3, mode: 'Normal', sys: { cpuPct: 3, topProcs: [], processes: [] } })));
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  const agentUrl = `http://127.0.0.1:${agent.address().port}`;
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'pc', type: 'remote-win', name: 'Windows PC', agentUrl }],
    services: [
      { id: 'pc:lumex-browser', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' },
      { id: 'helper', name: 'Lumex Helper', machineId: 'pc', parent: 'pc:lumex-browser', icon: 'lumex', url: agentUrl, probe: { type: 'http', url: agentUrl } },
    ],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    hub.kill();
    if (hub.exitCode === null && hub.signalCode === null) await once(hub, 'exit');
    agent.closeAllConnections();
    agent.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const full = await (await fetch(`${base}/api/fleet`)).json();
  const compact = await (await fetch(`${base}/api/fleet?view=compact`)).json();

  assert.equal(full.fleetServices.find((s) => s.id === 'helper')?.parentId, 'pc:lumex-browser');
  assert.equal(compact.fleetServices.find((s) => s.id === 'helper')?.parentId, 'pc:lumex-browser');
  assert.equal('parentId' in compact.fleetServices.find((s) => s.id === 'pc:lumex-browser'), false);
});

test('POST /api/service-parent lets the UI attach and detach services in prefs.json without editing config.json', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-parent-ui-'));
  const agent = http.createServer((req, res) => res.end(JSON.stringify({ agentVersion: 3, mode: 'Normal', sys: { cpuPct: 3, topProcs: [], processes: [] } })));
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  const agentUrl = `http://127.0.0.1:${agent.address().port}`;
  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'pc', type: 'remote-win', name: 'Windows PC', agentUrl }],
    services: [
      { id: 'pc:lumex-browser', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' },
      { id: 'sync', name: 'Lumex Sync', machineId: 'pc', icon: 'lumex', url: agentUrl, probe: { type: 'http', url: agentUrl } },
      { id: 'preset-child', name: 'Preset Child', machineId: 'pc', parent: 'pc:lumex-browser', icon: 'lumex', url: agentUrl, probe: { type: 'http', url: agentUrl } },
      { id: 'other', name: 'Other', machineId: 'pc', icon: 'server', url: agentUrl, probe: { type: 'http', url: agentUrl } },
    ],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: prefsPath, FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    hub.kill();
    if (hub.exitCode === null && hub.signalCode === null) await once(hub, 'exit');
    agent.closeAllConnections();
    agent.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const setParent = (body, headers = { 'X-Fleet-Action': '1' }) =>
    fetch(`${base}/api/service-parent`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  // Guarded mutation
  assert.equal((await setParent({ id: 'sync', parentId: 'pc:lumex-browser' }, {})).status, 403);

  // Attach sync under pc:lumex-browser via UI endpoint
  const attached = await setParent({ id: 'sync', parentId: 'pc:lumex-browser' });
  assert.equal(attached.status, 200);
  const compact1 = await (await fetch(`${base}/api/fleet?view=compact`)).json();
  assert.equal(compact1.fleetServices.find((s) => s.id === 'sync')?.parentId, 'pc:lumex-browser');
  assert.equal(createPrefsStore(prefsPath, ['pc']).get().serviceParents?.sync, 'pc:lumex-browser');

  // Prevents 2-level nesting and self-parenting
  assert.equal((await setParent({ id: 'other', parentId: 'sync' })).status, 400);
  assert.equal((await setParent({ id: 'pc:lumex-browser', parentId: 'other' })).status, 400);
  assert.equal((await setParent({ id: 'other', parentId: 'other' })).status, 400);

  // Detaching a UI-attached child cleans up prefs.json
  assert.equal((await setParent({ id: 'sync', parentId: null })).status, 200);
  const compact2 = await (await fetch(`${base}/api/fleet?view=compact`)).json();
  assert.equal('parentId' in compact2.fleetServices.find((s) => s.id === 'sync'), false);
  assert.equal(createPrefsStore(prefsPath, ['pc']).get().serviceParents, undefined);

  // Detaching a config.json child overrides it with null in prefs.json without touching config.json
  assert.equal((await setParent({ id: 'preset-child', parentId: null })).status, 200);
  const compact3 = await (await fetch(`${base}/api/fleet?view=compact`)).json();
  assert.equal('parentId' in compact3.fleetServices.find((s) => s.id === 'preset-child'), false);
  assert.equal(createPrefsStore(prefsPath, ['pc']).get().serviceParents?.['preset-child'], null);
});
