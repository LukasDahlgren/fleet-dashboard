import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { addressRefusal, listenOnTailscale } from '../hub/address.mjs';

test('the Hub answers to its own names only', () => {
  const check = (host, headers = {}) => addressRefusal({ headers: { host, ...headers } }, { hosts: ['fleet.example.com'], own: ['127.0.0.1', '100.64.0.1', 'fd7a::1'] });
  for (const host of ['127.0.0.1:8788', 'localhost:8788', '100.64.0.1:8788', '[fd7a::1]:8788', 'studio:8788', 'mac.tail1.ts.net:8443', 'MAC.tail1.ts.net', 'fleet.example.com']) {
    assert.equal(check(host), null, host);
  }
  for (const host of ['evil.example:8788', '100.64.0.9:8788', 'ts.net.evil.example', 'evilts.net', '127.0.0.1.evil.example', '', undefined]) {
    assert.equal(check(host), 'Wrong address.', String(host));
  }
  assert.match(check('mac.tail1.ts.net', { 'tailscale-funnel-request': '?1' }), /internet/);
});

test('every Hub route refuses a website that points its own name here', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-address-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }] }));
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_PORT: String(port), FLEET_CONFIG: config, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');
  const ask = (url, host, method = 'GET') => new Promise((resolve, reject) => {
    const headers = { host, origin: `http://${host}`, 'x-fleet-action': '1' };
    http.request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  for (const url of ['/', '/api/fleet', '/api/accounts', '/api/drop', '/api/drop/events']) assert.equal(await ask(url, `evil.example:${port}`), 403, url);
  assert.equal(await ask('/api/machines/mac/action', `evil.example:${port}`, 'POST'), 403);
  assert.equal(await ask('/api/accounts', `127.0.0.1:${port}`), 200);
  assert.equal(await ask('/api/health', 'mac.tail1.ts.net:8443'), 200);
});

test('the Hub keeps trying until Tailscale is up', async () => {
  const logs = [];
  const listened = [];
  const ips = [null, null, '100.64.0.1', '100.64.0.1'];
  let failOnce = true;
  await new Promise((resolve) => {
    void listenOnTailscale({
      getIp: async () => ips.shift(),
      listen: async (ip) => {
        if (failOnce) { failOnce = false; throw new Error('listen EADDRNOTAVAIL'); }
        listened.push(ip);
        resolve();
      },
      retryMs: 1,
      log: (line) => logs.push(line),
    });
  });
  assert.deepEqual(listened, ['100.64.0.1']);
  assert.equal(logs.length, 2); // each problem once, not every try
  assert.match(logs[1], /EADDRNOTAVAIL/);

  let tries = 0;
  const waiting = await listenOnTailscale({ getIp: async () => { tries += 1; return null; }, listen: async () => {}, retryMs: 5, log: () => {} });
  waiting.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(tries, 1);
});
