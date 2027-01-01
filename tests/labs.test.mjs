import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { labNotes, labReady, resolveLabs } from '../hub/labs.mjs';
import { createPrefsStore } from '../hub/prefs.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-labs-'));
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

async function startHub(t, dir, config, extraEnv = {}) {
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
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
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => hub.kill());
  let stderr = '';
  hub.stderr.on('data', (chunk) => { stderr += chunk; });
  await Promise.race([
    once(hub.stdout, 'data'),
    once(hub, 'exit').then(([code]) => { throw new Error(`Hub exited ${code}: ${stderr}`); }),
  ]);
  return { port, base: `http://127.0.0.1:${port}`, configPath, hub };
}

const act = (base, body, headers = { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' }) =>
  fetch(`${base}/api/labs`, { method: 'POST', headers, body: JSON.stringify(body) });

const mac = { id: 'mac', type: 'local-mac', name: 'Mac' };

test('saved Labs-page toggles override config, and missing setup is reported without inventing it', (t) => {
  const updateApp = path.join(tempDir(t), 'update-app');
  fs.writeFileSync(updateApp, '');
  assert.deepEqual(resolveLabs({ labs: { accounts: false, updates: false, t3: false, cloud: false } }, { saved: { t3: true } }), {
    accounts: false, updates: false, t3: true, cloud: false,
  });
  const ready = labReady({ t3: { repo: 'owner/root' } }, { updateAppPath: updateApp });
  assert.deepEqual(ready, { accounts: true, updates: true, t3: true, cloud: false });
  assert.deepEqual(labNotes({ accounts: true, updates: true, t3: true, cloud: true }, ready), {
    cloud: 'Add a cloud block in config.json. Tokens stay in Keychain.',
  });
  const file = path.join(tempDir(t), 'prefs.json');
  const store = createPrefsStore(file, ['mac']);
  store.setLab('accounts', false);
  store.setLab('cloud', true);
  assert.deepEqual(createPrefsStore(file, ['mac']).get().labs, { accounts: false, cloud: true });
});

test('the Labs page can turn a Lab on and off, hides it, and keeps the data', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'drop'), { recursive: true });
  const { base, configPath } = await startHub(t, dir, {
    machines: [mac],
    labs: { accounts: true, updates: false, t3: false, cloud: false },
  });
  const before = fs.readFileSync(configPath, 'utf8');

  const created = await fetch(`${base}/api/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ name: 'Keep me', category: 'tools' }),
  });
  assert.equal(created.status, 200);
  const accountsFile = path.join(dir, 'drop', 'accounts.json');
  assert.match(fs.readFileSync(accountsFile, 'utf8'), /Keep me/);

  assert.equal((await fetch(`${base}/api/labs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await act(base, { id: 'accounts', on: false }, { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${base}/api/labs`, { headers: { 'tailscale-funnel-request': '1' } })).status, 403);

  const off = await act(base, { id: 'accounts', on: false });
  assert.equal(off.status, 200);
  assert.equal((await off.json()).labs.accounts, false);
  const hidden = await (await fetch(`${base}/api/fleet?fresh=1`)).json();
  assert.equal(hidden.labs.accounts, false);
  assert.equal((await fetch(`${base}/api/accounts`)).status, 404);
  assert.match(fs.readFileSync(accountsFile, 'utf8'), /Keep me/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'prefs.json'), 'utf8')).labs, { accounts: false });

  const on = await act(base, { id: 'accounts', on: true });
  assert.equal(on.status, 200);
  const listed = await (await fetch(`${base}/api/accounts`)).json();
  assert.equal(listed.accounts.some((a) => a.name === 'Keep me'), true);
});

test('a fresh Hub stays Labs-off until the Labs page turns one on, and omitted labs stay on until then', async (t) => {
  const dir = tempDir(t);
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  const { base } = await startHub(t, dir, { ...example, machines: [mac] });
  assert.deepEqual((await (await fetch(`${base}/api/fleet?fresh=1`)).json()).labs, {
    accounts: false, updates: false, t3: false, cloud: false,
  });
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /#\/labs/);
  assert.match(html, /lab-toggle/);

  const turned = await act(base, { id: 'accounts', on: true });
  assert.equal(turned.status, 200);
  assert.equal((await (await fetch(`${base}/api/fleet?fresh=1`)).json()).labs.accounts, true);
  assert.equal((await fetch(`${base}/api/accounts`)).status, 200);

  const omittedDir = tempDir(t);
  const omitted = await startHub(t, omittedDir, {
    machines: [mac],
    t3: { repo: 'owner/root' },
    cloud: { railway: {} },
  });
  const live = await (await fetch(`${omitted.base}/api/fleet?fresh=1`)).json();
  assert.equal(live.labs.accounts, true);
  assert.equal(live.labs.t3, true);
  assert.equal(live.labs.cloud, true);
  assert.match(live.machines.find((m) => m.id === 'mac').t3Url, /^t3code:\/\/new\?/);

  const t3Off = await act(omitted.base, { id: 't3', on: false });
  assert.equal(t3Off.status, 200);
  const after = await (await fetch(`${omitted.base}/api/fleet?fresh=1`)).json();
  assert.equal(after.labs.t3, false);
  assert.equal(after.machines.find((m) => m.id === 'mac').t3Url, undefined);

  omitted.hub.kill();
  await once(omitted.hub, 'exit');
  const restarted = await startHub(t, omittedDir, {
    machines: [mac],
    t3: { repo: 'owner/root' },
    cloud: { railway: {} },
  });
  const again = await (await fetch(`${restarted.base}/api/fleet?fresh=1`)).json();
  assert.equal(again.labs.t3, false);
  assert.equal(again.labs.accounts, true);
  assert.equal(again.machines.find((m) => m.id === 'mac').t3Url, undefined);
});

test('turning cloud or T3 on without config says so, and turning cloud off keeps its files', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'drop'), { recursive: true });
  const alerts = path.join(dir, 'drop', 'cloud-alerts.json');
  fs.writeFileSync(alerts, '{"kept":true}\n');
  const { base } = await startHub(t, dir, {
    machines: [mac],
    labs: { accounts: false, updates: false, t3: false, cloud: true },
    cloud: { railway: {} },
  });

  const missing = await startHub(t, tempDir(t), {
    machines: [mac],
    labs: { accounts: false, updates: false, t3: false, cloud: false },
  });
  const t3On = await (await act(missing.base, { id: 't3', on: true })).json();
  assert.equal(t3On.labs.t3, true);
  assert.match(t3On.notes.t3, /t3\.repo/);
  const cloudOn = await (await act(missing.base, { id: 'cloud', on: true })).json();
  assert.equal(cloudOn.labs.cloud, true);
  assert.match(cloudOn.notes.cloud, /cloud block/);
  assert.equal(cloudOn.ready.cloud, false);

  const cloudOff = await act(base, { id: 'cloud', on: false });
  assert.equal(cloudOff.status, 200);
  const fleet = await (await fetch(`${base}/api/fleet?fresh=1`)).json();
  assert.equal(fleet.labs.cloud, false);
  assert.deepEqual(fleet.projects, []);
  assert.equal(fs.readFileSync(alerts, 'utf8'), '{"kept":true}\n');
});

test('turning Updates off hides it and leaves update history', async (t) => {
  const dir = tempDir(t);
  const updateApp = path.join(dir, 'update-app');
  fs.writeFileSync(updateApp, '#!/bin/sh\necho \'[]\'\n', { mode: 0o755 });
  const history = path.join(dir, 'updates');
  fs.mkdirSync(history, { recursive: true });
  fs.writeFileSync(path.join(history, 'kept.json'), '{"ok":true}\n');
  const { base } = await startHub(t, dir, {
    machines: [mac],
    terminal: { devices: [] },
    labs: { accounts: false, updates: true, t3: false, cloud: false },
  }, { FLEET_UPDATE_APP: updateApp });

  assert.equal((await (await fetch(`${base}/api/updates`)).json()).allowed, true);
  assert.equal((await act(base, { id: 'updates', on: false })).status, 200);
  assert.deepEqual(await (await fetch(`${base}/api/updates`)).json(), { allowed: false });
  assert.equal((await (await fetch(`${base}/api/fleet?fresh=1`)).json()).labs.updates, false);
  assert.equal(fs.readFileSync(path.join(history, 'kept.json'), 'utf8'), '{"ok":true}\n');
});
