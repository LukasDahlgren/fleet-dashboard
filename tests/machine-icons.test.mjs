import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAC, HARDWARE_KINDS, createMachineIcons, fallbackSvg, isHardwareKind, kindFromModel, kindFromModelName } from '../hub/machine-icons.mjs';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('pretend picture')]);
const HOUR = 3_600_000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-icons-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A pretend Mac: its CoreTypes has the given icons, and `sips` writes `png`. */
function fakeMac(t, { model = 'Mac15,12', modelName = '', resources = [], bundles = {}, png = PNG } = {}) {
  const coreTypes = tempDir(t);
  const add = (dir, names) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of names) fs.writeFileSync(path.join(dir, `com.apple.${name}.icns`), 'icns');
  };
  add(path.join(coreTypes, 'Resources'), resources);
  for (const [bundle, names] of Object.entries(bundles)) add(path.join(coreTypes, 'Library', bundle, 'Contents', 'Resources'), names);
  const mac = { calls: [], outputs: [], clock: 1_000_000, png };
  mac.icons = createMachineIcons({
    platform: 'darwin',
    coreTypes,
    now: () => mac.clock,
    run: async (cmd, args) => {
      mac.calls.push([cmd, ...args]);
      if (cmd.endsWith('/sysctl')) return { ok: Boolean(model), stdout: `${model}\n` };
      if (cmd.endsWith('/system_profiler')) return { ok: true, stdout: `Hardware:\n\n      Model Name: ${modelName}\n      Chip: Apple\n` };
      assert.equal(cmd, '/usr/bin/sips');
      const out = args[args.indexOf('--out') + 1];
      mac.outputs.push(out);
      if (!mac.png) return { ok: false, stdout: '' };
      fs.writeFileSync(out, mac.png);
      return { ok: true, stdout: '' };
    },
  });
  mac.rendered = () => mac.calls.filter(([cmd]) => cmd === '/usr/bin/sips').map((call) => path.basename(call.find((arg) => arg.endsWith('.icns'))));
  return mac;
}

test('hw.model is mapped to a kind of Mac', () => {
  const expected = {
    'macbook-air': ['MacBookAir10,1', 'MacBookAir7,2', 'Mac14,2', 'Mac14,15', 'Mac15,12', 'Mac16,13'],
    'macbook-pro': ['MacBookPro17,1', 'MacBookPro18,3', 'Mac14,7', 'Mac15,3', 'Mac16,1', 'MacBook10,1'],
    'mac-mini': ['Macmini9,1', 'Mac14,3', 'Mac14,12', 'Mac16,10', 'Mac16,11'],
    'mac-studio': ['Mac13,1', 'Mac13,2', 'Mac14,13', 'Mac15,14', 'Mac16,9'],
    imac: ['iMac21,1', 'iMacPro1,1', 'Mac15,4', 'Mac16,3'],
    'mac-pro': ['MacPro7,1', 'Mac14,8'],
  };
  for (const [kind, models] of Object.entries(expected)) {
    for (const model of models) assert.equal(kindFromModel(model), kind, model);
  }
  assert.equal(kindFromModel(' mac14,2\n'), 'macbook-air');
  for (const unknown of ['', null, undefined, 'Mac99,1', 'Mac14,20', 'x86_64', 'VirtualMac2,1']) assert.equal(kindFromModel(unknown), null, String(unknown));
});

test('the model name covers Macs newer than the list', () => {
  const names = { 'MacBook Air': 'macbook-air', 'MacBook Pro': 'macbook-pro', 'Mac mini': 'mac-mini', 'Mac Studio': 'mac-studio', iMac: 'imac', 'Mac Pro': 'mac-pro' };
  for (const [name, kind] of Object.entries(names)) assert.equal(kindFromModelName(name), kind, name);
  for (const unknown of ['', false, undefined, 'Apple Virtual Machine 1']) assert.equal(kindFromModelName(unknown), null);
});

test('every kind has its own drawing', async () => {
  const seen = new Set();
  const icons = createMachineIcons({ platform: 'linux', run: () => assert.fail('nothing should run outside macOS') });
  for (const kind of HARDWARE_KINDS) {
    const text = fallbackSvg(kind);
    assert.match(text, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 256 256"/, kind);
    assert.match(text, /<\/svg>$/, kind);
    assert.doesNotMatch(text, /undefined|NaN|null|<script|href=/, kind);
    const ids = [...text.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, `${kind} repeats an id`);
    for (const [, id] of text.matchAll(/url\(#([^)]+)\)/g)) assert.ok(ids.includes(id), `${kind} uses #${id}`);
    seen.add(text);
    const art = await icons.artwork(kind);
    assert.equal(art.type, 'image/svg+xml');
    assert.equal(art.body.toString('utf8'), text);
    assert.equal(await icons.artwork(kind), art, 'drawn once');
  }
  assert.equal(seen.size, HARDWARE_KINDS.length);
});

test('unknown kinds have no picture', async () => {
  const icons = createMachineIcons({ platform: 'linux' });
  for (const bad of ['auto', '', 'toaster', '../server', '__proto__', 'constructor', undefined]) {
    assert.equal(isHardwareKind(bad), false);
    assert.equal(fallbackSvg(bad), null);
    assert.equal(await icons.artwork(bad), null, String(bad));
  }
});

test('hardware in the config wins over what is detected, and a wrong one is reported once', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const { icons } = fakeMac(t, { model: 'Mac15,12' });
  const kind = async (machine, status) => (await icons.resolve(machine, status)).kind;
  assert.equal(await kind({ id: 'mac', type: 'local-mac' }), 'macbook-air');
  assert.equal(await kind({ id: 'mac', type: 'local-mac', hardware: 'auto' }), 'macbook-air');
  assert.equal(await kind({ id: 'mac', type: 'local-mac', hardware: ' Mac-Studio ' }), 'mac-studio');
  assert.equal(await kind({ id: 'pc', type: 'remote-win' }), 'pc-tower');
  assert.equal(await kind({ id: 'pc', type: 'remote-win', hardware: 'server' }), 'server');
  assert.equal(await kind({ id: 'nas', type: 'something-else' }), 'server');
  assert.equal(errors.mock.callCount(), 0);
  for (let i = 0; i < 3; i++) assert.equal(await kind({ id: 'pc', type: 'remote-win', hardware: 'toaster' }), 'pc-tower');
  assert.equal(errors.mock.callCount(), 1);
  assert.match(errors.mock.calls[0].arguments[0], /pc: unknown hardware "toaster"/);
});

test('another Mac is recognised by the model it reports, also after it goes offline', async (t) => {
  const { icons } = fakeMac(t, { model: 'Mac15,12' });
  const air = { id: 'air', type: 'remote-mac' };
  assert.deepEqual(await icons.resolve(air), { kind: DEFAULT_MAC, model: '', sure: false });
  assert.equal((await icons.forMachine(air)).sure, false);
  assert.deepEqual(await icons.view(air, { online: true, modelId: 'Macmini9,1' }), { hardware: 'mac-mini', artworkUrl: '/api/machines/air/artwork' });
  assert.deepEqual(await icons.view(air, { online: false }), { hardware: 'mac-mini', artworkUrl: '/api/machines/air/artwork' });
  assert.equal((await icons.forMachine(air)).sure, true);
});

test('this Mac is asked for its model once, and for its name when the model is new', async (t) => {
  const known = fakeMac(t, { model: 'MacBookPro17,1' });
  const mac = { id: 'mac', type: 'local-mac' };
  await Promise.all([known.icons.resolve(mac), known.icons.resolve(mac)]);
  assert.deepEqual(known.calls, [['/usr/sbin/sysctl', '-n', 'hw.model']]);
  known.clock += 25 * HOUR;
  await known.icons.resolve(mac);
  assert.equal(known.calls.length, 2);

  const fresh = fakeMac(t, { model: 'Mac99,1', modelName: 'Mac mini' });
  assert.deepEqual(await fresh.icons.resolve(mac), { kind: 'mac-mini', model: 'Mac99,1', sure: true });
  const silent = fakeMac(t, { model: '' });
  assert.deepEqual(await silent.icons.resolve(mac), { kind: DEFAULT_MAC, model: '', sure: false });
});

test("Apple's own icon is read from either place in CoreTypes and kept for a day", async (t) => {
  const mac = fakeMac(t, {
    resources: ['macbookair-13-2022-silver', 'macstudio'],
    bundles: { 'CoreTypes-0024.bundle': ['macbookair-13-2025-sky-blue'], 'Other.bundle': ['macmini-2024'] },
  });
  const [art, again] = await Promise.all([mac.icons.artwork('macbook-air'), mac.icons.artwork('macbook-air')]);
  assert.equal(art.type, 'image/png');
  assert.deepEqual(art.body, PNG);
  assert.equal(again, art);
  assert.deepEqual(mac.rendered(), ['com.apple.macbookair-13-2025-sky-blue.icns'], 'rendered once, the best icon first');
  assert.equal(fs.existsSync(path.dirname(mac.outputs[0])), false, 'the temp folder is gone');
  assert.equal((await mac.icons.artwork('mac-studio')).type, 'image/png');
  assert.equal((await mac.icons.artwork('mac-mini')).type, 'image/svg+xml', 'only CoreTypes-* bundles count');

  mac.clock += 23 * HOUR;
  await mac.icons.artwork('macbook-air');
  assert.equal(mac.rendered().length, 2);
  mac.clock += 2 * HOUR;
  await mac.icons.artwork('macbook-air');
  assert.equal(mac.rendered().length, 3);

  // PCs and servers are never looked up there.
  for (const kind of ['pc-tower', 'server']) assert.equal((await mac.icons.artwork(kind)).type, 'image/svg+xml');
  assert.equal(mac.rendered().length, 3);
});

test('a model that looks different gets its own icon, unless the config says it is something else', async (t) => {
  const mac = fakeMac(t, { model: 'MacBookPro17,1', resources: ['macbookpro-14-2021-space-gray', 'macbookpro-13-retina-touchid-space-gray', 'macstudio'] });
  await mac.icons.forMachine({ id: 'mac', type: 'local-mac' });
  await mac.icons.artwork('macbook-pro');
  await mac.icons.forMachine({ id: 'mac', type: 'local-mac', hardware: 'mac-studio' });
  assert.deepEqual(mac.rendered(), ['com.apple.macbookpro-13-retina-touchid-space-gray.icns', 'com.apple.macbookpro-14-2021-space-gray.icns', 'com.apple.macstudio.icns']);
});

test('the drawing stands in when sips fails or writes something else, and it is tried again later', async (t) => {
  const mac = fakeMac(t, { resources: ['macstudio'], png: null });
  assert.equal((await mac.icons.artwork('mac-studio')).type, 'image/svg+xml');
  mac.png = Buffer.from('not a png');
  mac.clock += 60_000;
  await mac.icons.artwork('mac-studio');
  assert.equal(mac.rendered().length, 1, 'not on every request');
  mac.clock += 10 * 60_000;
  assert.equal((await mac.icons.artwork('mac-studio')).type, 'image/svg+xml');
  mac.png = PNG;
  mac.clock += 11 * 60_000;
  assert.equal((await mac.icons.artwork('mac-studio')).type, 'image/png');
  assert.ok(mac.outputs.every((out) => !fs.existsSync(path.dirname(out))));
});

test('the Hub serves each machine its picture', async (t) => {
  const dir = tempDir(t);
  const agent = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', kind: 'mac', name: 'Mini', online: true, modelId: 'Mac16,10' }));
  }).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  const srv = http.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ machines: [
    { id: 'studio', type: 'local-mac', name: 'Studio', hardware: 'mac-studio' },
    { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: 'http://127.0.0.1:9' },
    { id: 'mini', type: 'remote-mac', name: 'Mini', agentUrl: `http://127.0.0.1:${agent.address().port}` },
    { id: 'gone', type: 'remote-mac', name: 'Gone', agentUrl: 'http://127.0.0.1:9' },
  ] }));
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    const closed = once(hub, 'exit');
    hub.kill();
    await closed;
    agent.close();
    agent.closeAllConnections();
  });
  await once(hub.stdout, 'data');
  const base = `http://127.0.0.1:${port}`;

  for (const view of ['default', 'web', 'compact']) {
    const { machines } = await (await fetch(`${base}/api/fleet?view=${view}`)).json();
    assert.deepEqual(machines.map((m) => [m.id, m.hardware, m.artworkUrl]), [
      ['studio', 'mac-studio', '/api/machines/studio/artwork'],
      ['pc', 'pc-tower', '/api/machines/pc/artwork'],
      ['mini', 'mac-mini', '/api/machines/mini/artwork'],
      ['gone', DEFAULT_MAC, '/api/machines/gone/artwork'],
    ], view);
  }

  const pc = await fetch(`${base}/api/machines/pc/artwork`);
  assert.equal(pc.status, 200);
  assert.equal(pc.headers.get('content-type'), 'image/svg+xml');
  assert.match(pc.headers.get('cache-control'), /max-age=3600/);
  assert.equal(pc.headers.get('x-content-type-options'), 'nosniff');
  const etag = pc.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]{20}"$/);
  assert.equal(await pc.text(), fallbackSvg('pc-tower'));
  const same = await fetch(`${base}/api/machines/pc/artwork`, { headers: { 'If-None-Match': etag } });
  assert.equal(same.status, 304);
  assert.equal(same.headers.get('etag'), etag);
  assert.equal(await same.text(), '');

  const onMac = process.platform === 'darwin'; // a real Mac has its own icons
  const mini = await fetch(`${base}/api/machines/mini/artwork`);
  assert.equal(mini.status, 200);
  assert.match(mini.headers.get('content-type'), onMac ? /^image\/(png|svg\+xml)$/ : /^image\/svg\+xml$/);
  if (!onMac) assert.equal(await mini.text(), fallbackSvg('mac-mini'));
  assert.equal((await fetch(`${base}/api/machines/gone/artwork`)).headers.get('cache-control'), 'private, no-cache', 'only a guess so far');

  for (const kind of HARDWARE_KINDS) assert.equal((await fetch(`${base}/api/machine-artwork/${kind}`)).status, 200, kind);
  for (const missing of ['machines/nope/artwork', 'machines/%E0%A4%A/artwork', 'machines/..%2Fpc/artwork', 'machine-artwork/toaster', 'machine-artwork/auto', 'machine-artwork/constructor']) {
    const res = await fetch(`${base}/api/${missing}`);
    assert.equal(res.status, 404, missing);
    assert.ok((await res.json()).error);
  }
});
