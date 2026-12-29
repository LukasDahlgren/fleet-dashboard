import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createUnlock } from '../hub/unlock.mjs';
import { createScreenProxy } from '../hub/screen-proxy.mjs';
import { remoteLinks } from '../hub/remote.mjs';
import lockModule from '../agent-win/lock.js';

const PC = { id: 'pc', type: 'remote-win', agentUrl: 'http://pc:8787', remote: { url: 'https://pc.ts.net:7443', unlock: true } };

function setup({ machines = [PC], pin = '135790' } = {}) {
  const pc = { locked: true, held: false, ok: true, holds: 0 };
  const clock = { now: 1_000_000 };
  const unlock = createUnlock({
    machines,
    now: () => clock.now,
    readPin: async () => pin,
    ask: async (_, body) => {
      if (body) pc.holds += 1;
      return { ok: pc.ok, data: { locked: pc.locked, held: pc.held } };
    },
  });
  return { pc, clock, unlock };
}
const status = (code) => (err) => err.status === code;

test('unlock: only PCs set up for it', async () => {
  const { unlock } = setup({ machines: [{ ...PC, remote: { url: PC.remote.url } }, { ...PC, id: 'mac', type: 'local-mac' }, { ...PC, id: 'text', remote: { unlock: 'true' } }] });
  for (const id of ['pc', 'mac', 'text', 'nope', '__proto__']) {
    assert.equal(unlock.has(id), false);
    await assert.rejects(unlock.ticket(id), status(404));
    await assert.rejects(unlock.redeem(id, 'x'), status(404));
    await assert.rejects(unlock.hold(id), status(404));
  }
  assert.equal(remoteLinks(PC).unlock, true);
  assert.equal('unlock' in remoteLinks({ ...PC, type: 'local-mac' }), false);
});

test('unlock: a ticket gives the PIN once, for one PC, within 30 seconds', async () => {
  const { unlock, clock } = setup({ machines: [PC, { ...PC, id: 'pc2' }] });
  const ticket = await unlock.ticket('pc');
  assert.equal(await unlock.redeem('pc', ticket), '135790');
  await assert.rejects(unlock.redeem('pc', ticket), status(403));
  await assert.rejects(unlock.redeem('pc2', await unlock.ticket('pc')), status(403));
  for (const bad of [undefined, null, '', 'guess', {}]) await assert.rejects(unlock.redeem('pc', bad), status(403));
  const late = await unlock.ticket('pc');
  clock.now += 30_000;
  await assert.rejects(unlock.redeem('pc', late), status(403));
});

test('unlock: stops after two PINs that did not work, until the PC is seen unlocked', async () => {
  const { unlock, pc } = setup();
  const spare = [await unlock.ticket('pc'), await unlock.ticket('pc'), await unlock.ticket('pc')];
  await unlock.redeem('pc', spare[0]);
  await unlock.redeem('pc', spare[1]);
  await assert.rejects(unlock.redeem('pc', spare[2]), status(429), 'tickets saved up do not get around it');
  await assert.rejects(unlock.ticket('pc'), status(429));
  pc.locked = false;
  await assert.rejects(unlock.ticket('pc'), status(409), 'an unlocked PC needs no PIN');
  pc.locked = true;
  assert.equal(await unlock.redeem('pc', await unlock.ticket('pc')), '135790');
});

test('unlock: gives nothing when the PC or the PIN is unclear', async () => {
  const { unlock, pc } = setup();
  pc.ok = false;
  await assert.rejects(unlock.ticket('pc'), status(502));
  pc.ok = true;
  pc.locked = null;
  await assert.rejects(unlock.ticket('pc'), status(502));
  for (const pin of ['', '12', 'pässword', '12\n34']) {
    const other = setup({ pin }).unlock;
    await assert.rejects(other.redeem('pc', await other.ticket('pc')), status(409));
  }
});

test('unlock: the screen page trades a ticket for the PIN, only from a listed phone', async (t) => {
  const { unlock, pc } = setup();
  const upstream = http.createServer((req, res) => res.end('tailremote')).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'https://mac.ts.net:7444';
  const start = async (extra) => {
    const proxy = createScreenProxy({ upstream: `http://127.0.0.1:${upstream.address().port}`, origin, devices: ['100.64.0.2'], ...extra }).listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(() => { proxy.close(); proxy.closeAllConnections(); });
    return proxy.address().port;
  };
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const port = await start({ unlock: { state: () => unlock.state('pc'), redeem: (x) => unlock.redeem('pc', x), hold: () => unlock.hold('pc') } });
  const phone = { host: 'mac.ts.net:7444', 'x-forwarded-for': '100.64.0.2', origin };
  const ask = (path, { method = 'POST', headers = phone, body, to = port } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: to, path, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });

  const ticket = await unlock.ticket('pc');
  const body = JSON.stringify({ ticket });
  for (const headers of [{ ...phone, 'x-forwarded-for': '100.64.0.3' }, { ...phone, origin: 'https://mac.ts.net:8443' }, { ...phone, origin: 'https://evil.example' }, { host: phone.host, 'x-forwarded-for': '100.64.0.2' }, { ...phone, 'tailscale-funnel-request': '?1' }]) {
    assert.equal((await ask('/__fleet/unlock', { headers, body })).status, 403);
  }
  assert.equal((await ask('/__fleet/unlock', { method: 'GET' })).status, 405);
  assert.equal((await ask('/__fleet/unlock', { body: 'nope' })).status, 400);
  assert.equal((await ask('/__fleet/unlock', { body: 'x'.repeat(5000) })).status, 413);
  const good = await ask('/__fleet/unlock', { body });
  assert.deepEqual(JSON.parse(good.text), { pin: '135790' });
  assert.equal(good.headers['cache-control'], 'no-store');
  assert.equal((await ask('/__fleet/unlock', { body })).status, 403, 'only once');
  assert.deepEqual(JSON.parse((await ask('/__fleet/lock', { method: 'GET' })).text), { locked: true, held: false });
  assert.equal((await ask('/__fleet/hold', { body: '{}' })).status, 200);
  assert.equal(pc.holds, 1);
  assert.equal((await ask('/__fleet/unlock.js', { method: 'GET' })).status, 200);

  // A machine that isn't set up for it has none of these.
  assert.equal((await ask('/__fleet/unlock', { body, to: await start({}) })).text, 'tailremote');
});

test('PC agent: locks again when the hold ends, unless someone is using it', async () => {
  const run = async ({ idle, locked = false, renew = false }) => {
    const calls = [];
    const lock = lockModule.createLock({
      holdSec: 0.05,
      renewSec: 0.01,
      run: async (cmd, args) => {
        calls.push(cmd);
        if (cmd === 'tasklist.exe') return { ok: true, stdout: locked ? '"LogonUI.exe","1","Console","1","9 K"' : 'INFO: No tasks' };
        if (cmd === 'powershell.exe') return { ok: idle !== null, stdout: `${idle}\r\n` };
        assert.deepEqual(args, ['user32.dll,LockWorkStation']);
        return { ok: true, stdout: '' };
      },
    });
    assert.deepEqual(await lock.state(), { locked, held: false });
    lock.hold();
    assert.equal((await lock.state()).held, true);
    const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
    if (renew) {
      await wait(35);
      lock.hold();
      await wait(30);
      assert.ok(!calls.includes('rundll32.exe'), 'renewed in time');
    }
    await wait(120);
    assert.equal((await lock.state()).held, false);
    return calls.includes('rundll32.exe');
  };
  assert.equal(await run({ idle: 300 }), true);
  assert.equal(await run({ idle: 300, renew: true }), true);
  assert.equal(await run({ idle: 0 }), false, 'someone is typing');
  assert.equal(await run({ idle: null }), true, 'locks when Windows does not say');
  assert.equal(await run({ idle: 300, locked: true }), false, 'already locked');
});
