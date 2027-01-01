import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { buildMagicPacket, normalizeMac } from '../hub/wol.mjs';
import { collectMacStatus } from '../hub/mac-metrics.mjs';
import { aggregateProcesses, resolvePinned, topUnpinned } from '../hub/processes.mjs';
import { bundleOf, closeMacApp, listMacApps, macAppIcon, openMacApp, resolveApps } from '../hub/apps.mjs';
import { MAX_NAME_LENGTH, MAX_PINS, MAX_QUICK_ACCESS, createPrefsStore, validatePrefs } from '../hub/prefs.mjs';
import { evaluateAutoShutdown, validateAutoShutdownInput } from '../hub/automation.mjs';
import {
  buildDropTargets,
  createDropStore,
  detectClientDevice,
  parseTailscaleStatus,
  sanitizeFileName,
} from '../hub/drop.mjs';
import {
  createWebAuthnStore,
  resolveWebAuthnOrigin,
} from '../hub/webauthn.mjs';
import {
  createPushStore,
  createVapidAuthHeader,
  encryptWebPushPayload,
  generateVapidKeys,
  validatePushSubscription,
} from '../hub/push.mjs';
import {
  sanitizeServiceOutput,
  validateServiceConfig,
  validateServicesConfig,
} from '../hub/services/schema.mjs';
import { evaluateDeclarativeService, runControl, runProbe } from '../hub/services/drivers.mjs';
import { createLoginReminders } from '../hub/login-reminders.mjs';
import { createServiceRegistry } from '../hub/services/registry.mjs';
import { accountDue, createAccountStore, monthlyTotals, nextCharge, validateAccount } from '../hub/accounts.mjs';
import { createLogoStore, findLogo, iconLinks, imageType, isPublicAddress, logoHost, publicGet } from '../hub/logos.mjs';
import { cleanInstalled, cleanSources, createUpdates, currentStep, setupLink, shortLine } from '../hub/updates.mjs';
import { checkSite, cloudAlerts, cloudService, createCloud, validateCloudConfig, withIds } from '../hub/cloud/index.mjs';
import railway, { railwayApps, railwayState } from '../hub/cloud/railway.mjs';
import cloudflare from '../hub/cloud/cloudflare.mjs';
import gdrive from '../hub/cloud/gdrive.mjs';
import { allRemoteLinks, remoteLinks } from '../hub/remote.mjs';
import { t3Link, t3Repo } from '../hub/t3.mjs';
import { createScreenFirewall, createScreenShare, portIsOpen } from '../hub/screen-firewall.mjs';
import wsl from '../agent-win/wsl.js';
import lumexAccess from '../agent-win/lumex-access.js';
import lumexControl from '../agent-win/lumex-control.js';
import lumexAdapter from '../hub/services/adapters/lumex.mjs';
import { createScreenProxy, phonePicture, readDirect, phoneScreen } from '../hub/screen-proxy.mjs';
import { createTerminals, parseSessions, rexServerArgs, sessionLink } from '../hub/terminals.mjs';
import { NotConnected, createRexConnections } from '../hub/rex-connection.mjs';
import { BOLD, CURSOR, UNDERLINE, checkInput, checkSize, createLiveTerminals, exceedsMaxLines, parseScreen, screenDelta, terminalAccess, terminalRefusal } from '../hub/terminal-live.mjs';
import {
  batchMessage,
  classifyMedia,
  createShrinker,
  detectShrinkTools,
  planVideo,
  scrubLocation,
  validateShrinkOptions,
  videoArgs,
} from '../hub/shrink.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-'));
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

test('normalizeMac accepts colon and hyphen formats and rejects invalid input', () => {
  assert.equal(normalizeMac('02-00-00-00-00-01'), '02:00:00:00:00:01');
  assert.equal(normalizeMac('02:00:00:00:00:01'), '02:00:00:00:00:01');
  assert.throws(() => normalizeMac('not-a-mac'));
  assert.throws(() => normalizeMac('02:00:00:00:00'));
});

test('remote screen links are checked, and a wrong one is left out', (t) => {
  const pc = (remote) => ({ id: 'pc', remote });
  assert.equal(remoteLinks({ id: 'pc' }), undefined);
  assert.deepEqual(remoteLinks(pc({ url: 'https://pc.ts.net:7443/' })), { url: 'https://pc.ts.net:7443' });
  const { appUrl } = remoteLinks(pc({ url: 'https://pc.ts.net:7443', rdp: 'pc.ts.net' }));
  assert.equal(appUrl, 'rdp://full%20address=s%3Apc.ts.net%3A3389');
  assert.equal(new URL(appUrl).href, appUrl);
  for (const bad of [{}, { url: 'http://pc.ts.net' }, { url: 'https://me:pw@pc.ts.net' }, { url: 'https://pc.ts.net', rdp: 'pc&x=y' }]) {
    assert.throws(() => remoteLinks(pc(bad)));
  }
  t.mock.method(console, 'error', () => {});
  assert.deepEqual([...allRemoteLinks([pc({ url: 'nope' }), { id: 'mac', remote: { url: 'https://mac.ts.net' } }]).keys()], ['mac']);
});

test('the T3 Code link starts a draft about the machine, and a wrong repository turns it off', (t) => {
  const url = new URL(t3Link(t3Repo({ repo: 'owner/root' }), { id: 'pc', name: 'Bed & PC' }));
  assert.equal(url.protocol + url.host, 't3code:new');
  assert.deepEqual([...url.searchParams], [['repo', 'owner/root'], ['prompt', 'About Bed & PC: ']]);
  assert.equal(t3Link(t3Repo(undefined), { id: 'pc' }), undefined);
  const logged = t.mock.method(console, 'error', () => {});
  for (const repo of [undefined, 'root', 'owner/root&x=y', 'https://github.com/owner/root']) assert.equal(t3Repo({ repo }), null);
  assert.equal(logged.mock.callCount(), 4);
});

test('a machine is not offered its own screen', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-own-screen-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ machines: [
    { id: 'mac', type: 'local-mac', name: 'Mac', tailscaleIp: '100.64.0.1', remote: { url: 'https://mac.ts.net:7443' } },
    { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: 'http://127.0.0.1:9', tailscaleIp: '100.64.0.3', remote: { url: 'https://pc.ts.net:7443' } },
  ] }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { hub.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await once(hub.stdout, 'data');
  const base = `http://127.0.0.1:${port}/api/fleet`;
  const offered = (data) => data.machines.filter((m) => m.remote).map((m) => m.id);
  const from = (ip) => ({ headers: ip ? { 'X-Forwarded-For': ip } : {} });
  const get = async (ip, view) => offered(await (await fetch(`${base}?view=${view}`, from(ip))).json());
  for (const view of ['web', 'compact', 'default']) {
    assert.deepEqual(await get('', view), ['pc'], view);
    assert.deepEqual(await get('100.64.0.1', view), ['pc'], view);
    assert.deepEqual(await get('100.64.0.3', view), ['mac'], view);
    assert.deepEqual(await get('100.64.0.2', view), ['mac', 'pc'], view);
  }
  // Live updates leave it out too.
  const events = await fetch(`${base}/events?view=web`, from('100.64.0.1'));
  const reader = events.body.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += Buffer.from((await reader.read()).value).toString('utf8');
  await reader.cancel();
  assert.deepEqual(offered(JSON.parse(/^data: (.*)$/m.exec(text)[1])), ['pc']);
});

test('phone screen setup is checked', () => {
  const phone = { url: 'https://mac.ts.net:7444/', port: 8789, devices: ['100.64.0.2', 'fd7a:115c:a1e0::2'] };
  const pc = (change) => ({ id: 'pc', remote: { url: 'https://pc.ts.net:7443', phone: { ...phone, ...change } } });
  assert.equal(phoneScreen({ id: 'pc', remote: { url: 'https://pc.ts.net:7443' } }), undefined);
  assert.deepEqual(phoneScreen(pc()), { origin: 'https://mac.ts.net:7444', port: 8789, devices: phone.devices });
  assert.throws(() => phoneScreen({ ...pc(), type: 'local-mac' }));
  assert.equal(phoneScreen({ ...pc(), type: 'local-mac', tailscaleIp: '100.64.0.1' }).port, 8789);
  // What clients get must not include the port or the allowed devices.
  assert.deepEqual(remoteLinks(pc()), { url: 'https://pc.ts.net:7443', phoneUrl: 'https://mac.ts.net:7444' });
  for (const bad of [{ url: 'http://mac.ts.net' }, { port: 80 }, { port: '8789' }, { devices: [] }, { devices: undefined }, { devices: ['*'] }, { devices: ['100.64.0.0/10'] }]) {
    assert.throws(() => phoneScreen(pc(bad)));
  }
});

test('phone screen lets in only the listed devices and passes on nothing about them', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', ETag: '"1"' });
        return res.end('<html><head><title>å</title></head><body></body></html>');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'https://mac.ts.net:7444';
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createScreenProxy({ upstream: target, origin, devices: ['100.64.0.2'], name: 'My "$&" <PC>' }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.close(); upstream.closeAllConnections(); });

  const phone = { host: 'mac.ts.net:7444', 'x-forwarded-for': '100.64.0.2' };
  const ask = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.address().port, path: url, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });

  const refused = {
    'no device': { host: phone.host },
    'another device': { ...phone, 'x-forwarded-for': '100.64.0.3' },
    'a claimed device in front': { ...phone, 'x-forwarded-for': '100.64.0.2, 100.64.0.3' },
    'a claimed device behind': { ...phone, 'x-forwarded-for': '100.64.0.3, 100.64.0.2' },
    'two headers': { ...phone, 'x-forwarded-for': ['100.64.0.2', '100.64.0.2'] },
    'the wrong address': { ...phone, host: '127.0.0.1:8789' },
    'the internet': { ...phone, 'tailscale-funnel-request': '?1' },
    'another site': { ...phone, 'sec-fetch-site': 'cross-site' },
  };
  for (const [who, headers] of Object.entries(refused)) {
    for (const url of ['/', '/api/clipboard', '/__fleet/phone.css', '/__fleet/phone.js', '/__fleet/keys.js', '/__fleet/connect.css', '/__fleet/connect.js']) assert.equal((await ask(url, { headers })).status, 403, `${who}: ${url}`);
  }
  for (const from of [undefined, 'null', 'https://mac.ts.net:8443', 'https://evil.example']) {
    const headers = { ...phone, ...(from && { origin: from }) };
    assert.equal((await ask('/api/offer', { method: 'POST', headers, body: '{}' })).status, 403, `POST from ${from}`);
  }
  assert.equal(seen.length, 0, 'nothing refused may reach the machine');

  const page = await ask('/', { headers: phone });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('<title>å</title><link rel="stylesheet" href="/__fleet/connect.css"><link rel="stylesheet" href="/__fleet/phone.css">'
    + '<script defer src="/__fleet/connect.js" data-machine="My &#34;$&#38;&#34; &#60;PC&#62;"></script><script type="module" src="/__fleet/phone.js"></script></head>'));
  assert.equal(Number(page.headers['content-length']), Buffer.byteLength(page.text));
  assert.equal(page.headers['x-frame-options'], undefined);
  assert.equal(page.headers['content-security-policy'], 'frame-ancestors https://mac.ts.net:*');
  assert.match((await ask('/__fleet/phone.css', { headers: phone })).text, /mouseDock/);
  assert.match((await ask('/__fleet/connect.css', { headers: phone })).text, /connectionBadge/);
  assert.match((await ask('/__fleet/connect.js', { headers: phone })).text, /connectionTitle/);
  assert.match((await ask('/__fleet/keys.js', { headers: phone })).headers['content-type'], /javascript/);
  assert.match((await ask('/__fleet/phone.js', { headers: phone })).headers['content-type'], /javascript/);

  const sent = await ask('/api/offer', {
    method: 'POST', body: '{"a":1}',
    headers: { ...phone, origin, 'content-type': 'application/json', 'x-filename': 'a.txt', cookie: 'secret=1', 'tailscale-user-login': 'me', 'x-forwarded-host': 'x' },
  });
  assert.equal(sent.text, '{"ok":true}');
  const last = seen.at(-1);
  assert.equal(last.body, '{"a":1}');
  assert.equal(last.headers.origin, target);
  assert.equal(last.headers.host, new URL(target).host);
  assert.equal(last.headers['x-filename'], 'a.txt');
  for (const name of ['cookie', 'tailscale-user-login', 'x-forwarded-for', 'x-forwarded-host']) assert.equal(last.headers[name], undefined, name);

  const post = async (url, body) => {
    await ask(url, { method: 'POST', body, headers: { ...phone, origin, 'content-type': 'application/json' } });
    return seen.at(-1);
  };
  const big = '{"sdp":"å","fps":120,"maxWidth":3840,"maxHeight":2160}';
  const hd = '{"sdp":"å","fps":30,"maxWidth":1920,"maxHeight":1080}';
  for (const url of ['/api/offer', '/api/sessions/a%20b/stream', '/api/sessions/1/display']) {
    const got = await post(url, big);
    assert.equal(got.body, hd, url);
    assert.equal(Number(got.headers['content-length']), Buffer.byteLength(hd), url);
  }
  assert.equal((await post('/api/clipboard', big)).body, big, 'other requests are left alone');
  const before = seen.length;
  assert.equal((await ask('/api/offer', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1), headers: { ...phone, origin } })).status, 413);
  assert.equal(seen.length, before);
});

test("phone screen reaches the Hub's own Mac through Direct Network", async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => { seen.push(req.headers); res.setHeader('Set-Cookie', 'tr_direct=SECRET'); res.end('ok'); }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const { port } = upstream.address();
  const file = path.join(tempDir(t), 'settings.json');
  const proxy = createScreenProxy({ upstream: 'https://mac.ts.net:7443', origin: 'https://mac.ts.net:7445', devices: ['100.64.0.2'], own: { ip: '100.64.0.1', direct: () => readDirect(file) } }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.close(); upstream.closeAllConnections(); });
  const ask = (from, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: proxy.address().port, path: '/api/offer', method, headers: { host: 'mac.ts.net:7445', origin: 'https://mac.ts.net:7445', 'x-forwarded-for': from, cookie: 'tr_direct=mine' } }, (res) => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject).end();
  });

  assert.equal((await ask('100.64.0.2')).statusCode, 503);
  fs.writeFileSync(file, JSON.stringify({ directNetwork: { enabled: false, port, token: 'SECRET' } }));
  assert.equal((await ask('100.64.0.2')).statusCode, 503);
  fs.writeFileSync(file, JSON.stringify({ directNetwork: { enabled: true, port, token: 'SECRET' } }));
  assert.equal((await ask('100.64.0.3')).statusCode, 403);
  assert.equal(seen.length, 0);
  const res = await ask('100.64.0.2', 'POST');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['set-cookie'], undefined, 'the passcode stays on the Mac');
  assert.equal(seen[0].cookie, 'tr_direct=SECRET');
  assert.equal(seen[0].host, `100.64.0.1:${port}`);
  assert.equal(seen[0].origin, `http://100.64.0.1:${port}`);
});

test('screen firewall: warns once when the rule is missing, and not right after sleep', async (t) => {
  const now = 1_800_000_000_000;
  const at = (secondsAgo, port = 7446) => `${port} ${now / 1000 - secondsAgo}\n`;
  const on = { port: 7446 };
  assert.equal(portIsOpen(null, '', now), false);
  assert.equal(portIsOpen(on, at(200), now), false);
  for (const bad of ['', undefined, 'x', '7446', at(3600), at(200, 7447), at(-3600)]) assert.equal(portIsOpen(on, bad, now), true, String(bad));

  const statusFile = path.join(tempDir(t), 'status');
  const sent = [];
  const firewall = createScreenFirewall({ statusFile, direct: () => on, notify: async (m) => sent.push(m) });
  await firewall.check();
  await firewall.check();
  assert.equal(firewall.warning(), undefined);
  await firewall.check();
  await firewall.check();
  assert.match(firewall.warning(), /firewall rule is missing/);
  assert.equal(sent.length, 1);
  fs.writeFileSync(statusFile, `7446 ${Math.floor(Date.now() / 1000)}\n`);
  await firewall.check();
  assert.equal(firewall.warning(), undefined);
});

test('phone picture: HD and 30 fps at most, and nothing smaller is raised', () => {
  const size = (body) => JSON.parse(phonePicture(JSON.stringify(body)));
  assert.deepEqual(size({ maxWidth: 2160, maxHeight: 3840 }), { maxWidth: 1080, maxHeight: 1920 });
  assert.deepEqual(size({ maxWidth: 0, maxHeight: 0 }), { maxWidth: 1920, maxHeight: 1080 });
  assert.deepEqual(size({ fps: 15, maxWidth: 1280, maxHeight: 720, maxBitrateMbps: 3 }), { fps: 15, maxWidth: 1280, maxHeight: 720, maxBitrateMbps: 3 });
  for (const other of ['not json', '[1]', 'null', '']) assert.equal(phonePicture(other), other);
});

test('screen share: turns off after 2 minutes without a viewer', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const dir = tempDir(t);
  const helper = path.join(dir, 'helper');
  fs.writeFileSync(helper, '');
  let on = true;
  let sessions = 'Sessions: none';
  let stuck = false;
  let changes = 0;
  const offs = [];
  const sent = [];
  const share = createScreenShare({
    direct: () => (on ? { port: 7446 } : null), script: 'mac-screen.sh', helper, rule: path.join(dir, 'rule'),
    notify: async (m) => sent.push(m), onChange: () => { changes += 1; },
    run: async (file, args) => {
      if (args[0] === 'status') { if (!sessions) throw new Error('gone'); return { stdout: `Status: Ready\n${sessions}\nPeers:\n` }; }
      offs.push(args[0]);
      if (stuck) throw Object.assign(new Error('x'), { stderr: 'still open' });
      on = args[0] === 'on';
      return { stdout: '' };
    },
  });
  const min = (n) => 1_800_000_000_000 + n * 60_000;
  await share.check(min(0));
  await share.check(min(1.9));
  sessions = 'Sessions:\n  - iPhone';
  await share.check(min(3));
  sessions = '';
  await share.check(min(4.9));
  assert.deepEqual(offs, [], 'counts from the last viewer');
  stuck = true;
  await share.check(min(5));
  await share.check(min(5.25));
  assert.equal(sent.length, 1, 'says once that it failed');
  assert.equal(changes, 0);
  stuck = false;
  await share.check(min(5.5));
  assert.equal(on, false);
  assert.equal(changes, 1);
  await share.check(min(60));
  assert.deepEqual(offs, ['off', 'off', 'off']);
  on = true;
  await share.check(min(61));
  assert.equal(on, true, 'the 2 minutes start over');
});

test('screen share: needs setup, switches one at a time, and passes on why it failed', async (t) => {
  const dir = tempDir(t);
  const helper = path.join(dir, 'helper');
  const rule = path.join(dir, 'rule');
  const ran = [];
  let answer = async () => {};
  const share = createScreenShare({ direct: () => null, script: 'mac-screen.sh', helper, rule, run: (file, args) => { ran.push([file, ...args]); return answer(); } });
  assert.deepEqual(share.view(), { on: false, ready: false });
  assert.match((await share.set(true)).data.error, /setup/);
  assert.equal(ran.length, 0);

  fs.writeFileSync(helper, '');
  let finish;
  answer = () => new Promise((resolve) => { finish = resolve; });
  const first = share.set(true);
  assert.equal((await share.set(false)).status, 409);
  fs.writeFileSync(rule, ''); // a rule left behind counts as on
  finish();
  assert.deepEqual(await first, { status: 200, data: { ok: true, on: true, ready: true } });

  answer = async () => { throw Object.assign(new Error('x'), { stderr: 'noise\nPort 7446 is still open.\n' }); };
  assert.deepEqual(await share.set(false), { status: 502, data: { error: 'Port 7446 is still open.' } });
  assert.deepEqual(ran, [['mac-screen.sh', 'on'], ['mac-screen.sh', 'off']]);
});

test('buildMagicPacket produces valid 102-byte WOL payload', () => {
  const pkt = buildMagicPacket('02:00:00:00:00:01');
  assert.equal(pkt.length, 102);
  for (let i = 0; i < 6; i += 1) {
    assert.equal(pkt[i], 0xff);
  }
  const expectedMac = Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x01]);
  for (let rep = 0; rep < 16; rep += 1) {
    const slice = pkt.subarray(6 + rep * 6, 12 + rep * 6);
    assert.deepEqual(slice, expectedMac);
  }
});

test('collectMacStatus returns populated Apple Silicon metrics', async () => {
  const status = await collectMacStatus({ id: 'mac', name: 'Test Mac', role: 'Hub' });
  assert.equal(status.online, true);
  assert.equal(status.kind, 'mac');
  assert.ok(status.cores >= 1);
  assert.ok(status.ramTotalGb > 0);
  assert.ok(status.diskTotalGb > 0);
  assert.ok(status.diskFreeGb >= 0);
  assert.ok(status.gpuPct === null || (typeof status.gpuPct === 'number' && status.gpuPct >= 0 && status.gpuPct <= 100));
  assert.ok(['Normal', 'Warn', 'Critical'].includes(status.memoryPressure));
  assert.equal(typeof status.services.Tailscale, 'boolean');
});

test('aggregateProcesses sums same-named processes and keeps idle ones', () => {
  const list = aggregateProcesses([
    { name: 'svchost', pct: 0.9 },
    { name: 'Lumex', pct: 0 },
    { name: 'svchost', pct: 0.4 },
    { name: '', pct: 5 },
  ]);
  assert.deepEqual(list, [
    { name: 'svchost', pct: 1.3 },
    { name: 'Lumex', pct: 0 },
  ]);
  assert.deepEqual(aggregateProcesses(null), []);
});

test('resolvePinned reports running, stopped and unknown in pin order', () => {
  const processes = [{ name: 'Lumex', pct: 0 }, { name: 'caddy', pct: 1.2 }];
  assert.deepEqual(resolvePinned(['steam', 'lumex.exe', 'Caddy', 'Lum'], processes), [
    { name: 'steam', running: false, pct: null },
    { name: 'lumex.exe', running: true, pct: 0 },
    { name: 'Caddy', running: true, pct: 1.2 },
    { name: 'Lum', running: false, pct: null }, // whole names only
  ]);
  // With only a partial list, a missing name is unknown rather than stopped.
  assert.deepEqual(resolvePinned(['caddy', 'steam'], null, processes), [
    { name: 'caddy', running: true, pct: 1.2 },
    { name: 'steam', running: null, pct: null },
  ]);
});

test('topUnpinned skips pinned and idle processes', () => {
  const processes = [{ name: 'a', pct: 9 }, { name: 'B', pct: 5 }, { name: 'c', pct: 2 }, { name: 'd', pct: 0 }];
  assert.deepEqual(topUnpinned(processes, ['b.exe']).map((p) => p.name), ['a', 'c']);
  assert.equal(topUnpinned(processes, [], 1).length, 1);
});

test('collectMacStatus lists all running processes, including idle ones', { skip: process.platform !== 'darwin' }, async () => {
  const { processes, topProcs } = await collectMacStatus({ id: 'mac' });
  assert.ok(processes.length > topProcs.length);
  assert.ok(processes.some((p) => p.pct === 0));
  assert.equal(resolvePinned(['launchd'], processes)[0].running, true);
});

test('validatePrefs trims, removes duplicates and rejects bad input', () => {
  const pins = (mac) => ({ pinnedProcesses: { mac } });
  assert.deepEqual(validatePrefs(pins([' Lumex ', 'lumex.exe', 'caddy']), ['mac']), pins(['Lumex', 'caddy']));
  assert.deepEqual(validatePrefs(pins([]), ['mac']), pins([]));
  for (const bad of [null, [], {}, { pinnedProcesses: [] }, pins('Lumex'), pins([1]), pins(['  ']), pins(['a\nb']),
    pins(['x'.repeat(MAX_NAME_LENGTH + 1)]), pins(Array.from({ length: MAX_PINS + 1 }, (_, i) => `p${i}`)),
    { pinnedProcesses: { other: [] } }, JSON.parse('{"pinnedProcesses":{"__proto__":["x"]}}')]) {
    assert.throws(() => validatePrefs(bad, ['mac']), undefined, JSON.stringify(bad));
  }
});

test('prefs store persists, merges per machine and survives a damaged file', (t) => {
  const file = path.join(tempDir(t), 'prefs.json');
  const store = createPrefsStore(file, ['mac', 'pc']);
  assert.deepEqual(store.get(), { pinnedProcesses: {}, apps: {}, quickAccess: [], layouts: {} });
  store.update({ pinnedProcesses: { mac: ['Lumex'] } });
  store.update({ pinnedProcesses: { pc: ['caddy'] } });
  const expected = { pinnedProcesses: { mac: ['Lumex'], pc: ['caddy'] }, apps: {}, quickAccess: [], layouts: {} };
  assert.deepEqual(createPrefsStore(file, ['mac', 'pc']).get(), expected);
  assert.throws(() => store.update({ pinnedProcesses: { mac: [''] } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
  // A machine removed from config.json doesn't take the other pins with it.
  assert.deepEqual(createPrefsStore(file, ['pc']).get(), { pinnedProcesses: { pc: ['caddy'] }, apps: {}, quickAccess: [], layouts: {} });

  t.mock.method(console, 'error', () => {});
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(createPrefsStore(file, ['mac']).get(), { pinnedProcesses: {}, apps: {}, quickAccess: [], layouts: {} });
});

test('Hub API resolves pins for a Windows agent and guards POST /api/prefs', async (t) => {
  const dir = tempDir(t);
  let processes = [{ name: 'Lumex', pct: 0 }, { name: 'dwm', pct: 2.5 }];
  const agent = http.createServer((req, res) => {
    res.end(JSON.stringify({ agentVersion: 3, mode: 'Normal', sys: { cpuPct: 3, topProcs: [{ name: 'dwm', pct: 2.5 }], processes } }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'pc', type: 'remote-win', name: 'PC', agentUrl: `http://127.0.0.1:${agent.address().port}` }],
    services: [{ id: 'pc:lumex-browser', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' }],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: prefsPath, FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const fleet = async () => (await fetch(`${base}/api/fleet?fresh=1`)).json();
  const post = (body, headers = { 'X-Fleet-Action': '1' }) =>
    fetch(`${base}/api/prefs`, { method: 'POST', headers, body: JSON.stringify(body) });
  const pins = { pinnedProcesses: { pc: ['steam', 'lumex'] } };

  assert.deepEqual((await fleet()).prefs, { pinnedProcesses: {}, apps: {}, quickAccess: [], layouts: {} });
  assert.equal((await post(pins, {})).status, 403);
  assert.equal((await post(pins, { 'X-Fleet-Action': '1', Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ pinnedProcesses: { nope: [] } })).status, 400);
  assert.equal(fs.existsSync(prefsPath), false);

  assert.deepEqual(await (await post(pins)).json(), { ok: true, prefs: { ...pins, apps: {}, quickAccess: [], layouts: {} } });
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsPath, 'utf8')), { ...pins, apps: {}, quickAccess: [], layouts: {} });

  const data = await fleet();
  assert.deepEqual(data.prefs, { ...pins, apps: {}, quickAccess: [], layouts: {} });
  assert.deepEqual(data.machines[0].pinnedProcs, [
    { name: 'steam', running: false, pct: null },
    { name: 'lumex', running: true, pct: 0 },
  ]);
  assert.deepEqual(data.machines[0].topProcs, [{ name: 'dwm', pct: 2.5 }]);
  assert.equal('processes' in data.machines[0], false);

  const list = await (await fetch(`${base}/api/machines/pc/processes`)).json();
  assert.deepEqual(list, { complete: true, processes: [{ name: 'dwm', pct: 2.5 }, { name: 'Lumex', pct: 0 }] });

  const act = (url, body, headers = { 'X-Fleet-Action': '1' }) => fetch(`${base}${url}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const [svc] = data.fleetServices;
  assert.equal((await act('/api/quick-access', { id: svc.id, pinned: true }, {})).status, 403);
  assert.equal((await act('/api/quick-access', { id: 'nope', pinned: true })).status, 404);
  assert.equal((await act('/api/quick-access', { id: svc.id })).status, 400);
  assert.deepEqual((await (await act('/api/quick-access', { id: svc.id, pinned: true })).json()).prefs.quickAccess, [svc.id]);
  assert.equal((await act('/api/projects/x/launch', {}, {})).status, 403);
  assert.equal((await act('/api/projects/x/launch', {})).status, 404);
  assert.equal((await fetch(`${base}/api/projects/x/deployment`, { method: 'DELETE' })).status, 403);
  const launchPage = await fetch(`${base}/launch?id=x`);
  assert.deepEqual([launchPage.status, launchPage.headers.get('content-security-policy')], [200, "frame-ancestors 'none'"]);

  processes = undefined; // agent older than v3
  assert.equal((await fleet()).machines[0].pinnedProcs[0].running, null);
});

test('auto-shutdown countdown and idle guards work accurately', () => {
  const t0 = 1_700_000_000_000;
  const cd = validateAutoShutdownInput({ mode: 'countdown', minutes: 30 }, t0);
  const onlineIdle = { online: true, sys: { locked: true, cpuPct: 3 }, gpu: { utilPct: 1, encPct: 0 }, lumex: { browserReady: false } };

  let r = evaluateAutoShutdown(cd, onlineIdle, t0 + 10 * 60_000);
  assert.equal(r.shouldShutdown, false);
  assert.equal(r.view.remainingSec, 20 * 60);

  r = evaluateAutoShutdown(r.nextRule, onlineIdle, t0 + 30 * 60_000);
  assert.equal(r.shouldShutdown, true);
  assert.equal(r.view.remainingSec, 0);

  // Repeated evaluation after trigger does not re-trigger; going offline disarms.
  const r2 = evaluateAutoShutdown(r.nextRule, onlineIdle, t0 + 30 * 60_000 + 5000);
  assert.equal(r2.shouldShutdown, false);
  const r3 = evaluateAutoShutdown(r2.nextRule, { online: false }, t0 + 31 * 60_000);
  assert.equal(r3.nextRule.mode, 'off');

  // Idle mode pauses when at desk, streaming, or busy, and triggers only after continuous idle.
  const idleRule = validateAutoShutdownInput({ mode: 'idle', minutes: 30 }, t0);
  const unlocked = { ...onlineIdle, sys: { locked: false, cpuPct: 3 } };
  let ir = evaluateAutoShutdown(idleRule, unlocked, t0);
  assert.equal(ir.view.pausedReason, 'At desk');
  assert.equal(ir.shouldShutdown, false);

  const streaming = { ...onlineIdle, gpu: { utilPct: 5, encPct: 18 }, lumex: { browserReady: true } };
  ir = evaluateAutoShutdown(ir.nextRule, streaming, t0 + 5 * 60_000);
  assert.equal(ir.view.pausedReason, 'Streaming');

  // Becomes idle at t0 + 10m
  ir = evaluateAutoShutdown(ir.nextRule, onlineIdle, t0 + 10 * 60_000);
  assert.equal(ir.view.pausedReason, null);
  assert.equal(ir.view.remainingSec, 30 * 60);
  assert.equal(ir.shouldShutdown, false);

  // Still idle 29m later
  ir = evaluateAutoShutdown(ir.nextRule, onlineIdle, t0 + 39 * 60_000);
  assert.equal(ir.view.remainingSec, 60);
  assert.equal(ir.shouldShutdown, false);

  // 30m idle reached -> triggers shutdown
  ir = evaluateAutoShutdown(ir.nextRule, onlineIdle, t0 + 40 * 60_000);
  assert.equal(ir.shouldShutdown, true);
});

test('Hub API supports restart, auto-shutdown, and Wake & Start Lumex flow', async (t) => {
  const dir = tempDir(t);
  let pcOnline = false;
  let lumexLive = false;
  const receivedPower = [];
  const receivedLumex = [];

  const agent = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    if (!pcOnline) {
      res.destroy();
      return;
    }
    if (req.url.startsWith('/api/status')) {
      res.end(JSON.stringify({
        agentVersion: 3,
        mode: 'RemoteLow',
        sys: { locked: true, cpuPct: 4, ramUsedGb: 8, ramTotalGb: 32, diskFreeGb: 200, diskTotalGb: 500, topProcs: [], processes: [] },
        gpu: { utilPct: 0, encPct: 0, tempC: 35, limitW: 100, powerW: 12 },
        lumex: { appRunning: lumexLive, caddyRunning: true, gatewayRunning: true, browserListening: lumexLive, browserReady: lumexLive },
      }));
      return;
    }
    if (req.url === '/api/lumex' && req.method === 'POST') {
      receivedLumex.push(body.action);
      if (body.action === 'start-browser') lumexLive = true;
      res.end(JSON.stringify({ ok: true, browserReady: lumexLive }));
      return;
    }
    if (req.url === '/api/power' && req.method === 'POST') {
      receivedPower.push(body.action);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'pc', type: 'remote-win', name: 'PC', macAddress: '02:00:00:00:00:01', agentUrl: `http://127.0.0.1:${agent.address().port}` }],
    services: [{ id: 'pc:lumex-browser', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' }],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env,
      FLEET_CONFIG: configPath,
      FLEET_PREFS: prefsPath,
      FLEET_PORT: String(port),
      FLEET_WOL_DRY_RUN: '1',
      FLEET_WAKE_POLL_MS: '60',
      FLEET_WAKE_START_TIMEOUT_MS: '5000',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const getFleet = async () => (await fetch(`${base}/api/fleet?fresh=1`)).json();
  const postAction = async (body) => fetch(`${base}/api/machines/pc/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify(body),
  });

  // Offline PC exposes Wake & Start on Lumex
  let f = await getFleet();
  let lumexSvc = f.fleetServices.find((s) => s.id === 'pc:lumex-browser');
  assert.equal(lumexSvc.startAction?.action, 'lumex-wake-start');
  assert.equal(lumexSvc.startAction?.label, 'Wake & Start');
  // SSH is a machine property, not a service
  assert.deepEqual(f.fleetServices.map((s) => [s.name, s.machineName]), [['Lumex', 'PC']]);
  assert.equal(typeof f.machines[0].sshReachable, 'boolean');

  // A plain wake is visible to every client, and Lumex can be queued behind it
  assert.equal(f.machines[0].waking, false);
  assert.equal((await postAction({ action: 'wol' })).status, 200);
  f = await getFleet();
  lumexSvc = f.fleetServices.find((s) => s.id === 'pc:lumex-browser');
  assert.equal(f.machines[0].waking, true);
  assert.equal(lumexSvc.statusText, 'PC is waking…');
  assert.deepEqual([lumexSvc.startAction?.action, lumexSvc.startAction?.label], ['lumex-wake-start', 'Start when ready']);

  // Trigger Wake & Start -> enters waking phase, then boots PC and starts Lumex
  const wsRes = await postAction({ action: 'lumex-wake-start' });
  assert.equal(wsRes.status, 200);
  f = await getFleet();
  lumexSvc = f.fleetServices.find((s) => s.id === 'pc:lumex-browser');
  assert.equal(lumexSvc.statusText, 'Waking PC…');
  assert.equal(lumexSvc.transition, 'waking');

  // Simulate PC coming online -> Hub automatically calls /api/lumex start-browser
  pcOnline = true;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 80));
    if (lumexLive) break;
  }
  assert.deepEqual(receivedLumex, ['start-browser']);
  f = await getFleet();
  lumexSvc = f.fleetServices.find((s) => s.id === 'pc:lumex-browser');
  assert.equal(lumexSvc.statusText, 'Browser on');
  assert.ok(!f.machines[0].waking);

  // Auto-shutdown set + clear
  const setRes = await postAction({ action: 'auto-shutdown', mode: 'countdown', minutes: 60 });
  assert.equal(setRes.status, 200);
  f = await getFleet();
  assert.equal(f.machines[0].autoShutdown.mode, 'countdown');
  assert.ok(f.machines[0].autoShutdown.remainingSec > 3500);

  // Restart forwards action='restart' and clears auto-shutdown
  const restartRes = await postAction({ action: 'restart' });
  assert.equal(restartRes.status, 200);
  assert.deepEqual(receivedPower, ['restart']);
  f = await getFleet();
  assert.equal(f.machines[0].autoShutdown.mode, 'off');
  assert.equal(f.machines[0].restarting, true);
});

test('drop store handles text, links, streaming files, expiry, extend, pin, and quota', async (t) => {
  const dir = tempDir(t);
  const targets = buildDropTargets({ machines: [{ id: 'mac', name: 'MacBook Air', type: 'local-mac' }, { id: 'pc', name: 'Windows PC', type: 'remote-win' }] });
  assert.deepEqual(targets.map((x) => x.id), ['all', 'iphone', 'mac', 'pc']);
  assert.equal(sanitizeFileName('../../evil/dir/photo.png'), 'photo.png');

  const store = createDropStore({ dataDir: dir, targets, maxFileBytes: 1024, maxTotalBytes: 2048 });
  const t0 = 1_700_000_000_000;
  const linkItem = store.addText({ text: 'https://example.com/test', target: 'iphone', from: 'Mac', now: t0 });
  assert.equal(linkItem.kind, 'link');
  assert.equal(linkItem.target, 'iphone');

  const noteItem = store.addText({ text: 'hello world', target: 'pc', from: 'iPhone', now: t0 + 1000 });
  assert.equal(noteItem.kind, 'text');

  // Filter by target returns targeted + all
  assert.equal(store.list({ target: 'iphone', now: t0 + 2000 }).items.length, 1);
  assert.equal(store.list({ target: 'pc', now: t0 + 2000 }).items.length, 1);

  // Pin protects from expiry; unpinned expires after 24h
  store.extend(linkItem.id, { pinned: true }, t0 + 2000);
  store.extend(noteItem.id, { hours: 24 }, t0 + 2000);
  const after25h = store.list({ now: t0 + 25 * 3600_000 });
  assert.equal(after25h.items.length, 2); // note extended to 48h, link pinned
  const after50h = store.list({ now: t0 + 50 * 3600_000 });
  assert.equal(after50h.items.length, 1);
  assert.equal(after50h.items[0].id, linkItem.id);

  // Streaming file upload + delete removes blob
  const { Readable } = await import('node:stream');
  const img = await store.addFileStream(Readable.from([Buffer.from('fake-png-bytes')]), {
    fileName: 'shot.png', mimeType: 'image/png', target: 'all', from: 'Mac', now: t0 + 51 * 3600_000,
  });
  assert.equal(img.kind, 'image');
  assert.equal(fs.existsSync(store.filePathFor(img.id)), true);

  // Oversize file rejected and .part cleaned up
  await assert.rejects(() => store.addFileStream(Readable.from([Buffer.alloc(1500)]), {
    fileName: 'huge.bin', mimeType: 'application/octet-stream', now: t0 + 51 * 3600_000,
  }));

  assert.equal(store.remove(img.id), true);
  assert.equal(fs.existsSync(store.filePathFor(img.id)), false);
});

test('Hub Drop HTTP API streams files, guards mutations, and blocks inline SVG', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  const dropDir = path.join(dir, 'drop');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: prefsPath, FLEET_DROP_DIR: dropDir, FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  // Missing guard rejected
  assert.equal((await fetch(`${base}/api/drop/text`, { method: 'POST', body: JSON.stringify({ text: 'hi' }) })).status, 403);
  // Tailscale serve X-Forwarded-Host origin accepted on loopback, evil origin rejected
  assert.equal((await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', Origin: 'https://evil.example', 'X-Forwarded-Host': 'studio.example.ts.net' },
    body: JSON.stringify({ text: 'nope' }),
  })).status, 403);
  const fwdRes = await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', Origin: 'https://studio.example.ts.net', 'X-Forwarded-Host': 'studio.example.ts.net' },
    body: JSON.stringify({ text: 'via tailscale serve', target: 'all', from: 'iPhone' }),
  });
  assert.equal(fwdRes.status, 201);
  const { item: fwdItem } = await fwdRes.json();
  assert.equal((await fetch(`${base}/api/drop/${fwdItem.id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } })).status, 200);

  // Text drop to all (visible to local mac)
  const textRes = await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ text: 'clipboard snippet', target: 'all', from: 'Spoofed' }),
  });
  assert.equal(textRes.status, 201);
  const { item: textItem } = await textRes.json();
  assert.equal(textItem.target, 'all');
  // Sender name is stamped server-side from the authenticated device
  assert.equal(textItem.from, 'Mac');
  assert.equal(textItem.fromDeviceId, 'mac');

  // Raster screenshots (PNG + non-standard image/jpg + AVIF) serve inline with ?inline=1 and attachment by default
  const pngRes = await fetch(`${base}/api/drop/file`, {
    method: 'POST',
    headers: {
      'X-Fleet-Action': '1',
      'X-Drop-Name': encodeURIComponent('shot.png'),
      'X-Drop-Target': 'all',
      'Content-Type': 'image/png',
    },
    body: 'fake-png',
  });
  assert.equal(pngRes.status, 201);
  const { item: pngItem } = await pngRes.json();
  assert.equal(pngItem.kind, 'image');
  const pngInline = await fetch(`${base}/api/drop/${pngItem.id}/file?inline=1`);
  assert.equal(pngInline.status, 200);
  assert.match(pngInline.headers.get('content-disposition'), /^inline;/);
  assert.equal(pngInline.headers.get('content-type'), 'image/png');
  const pngDl = await fetch(`${base}/api/drop/${pngItem.id}/file`);
  assert.equal(pngDl.status, 200);
  assert.match(pngDl.headers.get('content-disposition'), /^attachment;/);

  const jpgAliasRes = await fetch(`${base}/api/drop/file`, {
    method: 'POST',
    headers: {
      'X-Fleet-Action': '1',
      'X-Drop-Name': encodeURIComponent('photo.jpg'),
      'X-Drop-Target': 'all',
      'Content-Type': 'image/jpg',
    },
    body: 'fake-jpg',
  });
  assert.equal(jpgAliasRes.status, 201);
  const { item: jpgItem } = await jpgAliasRes.json();
  assert.equal(jpgItem.kind, 'image');
  assert.equal(jpgItem.mimeType, 'image/jpeg');
  const jpgInline = await fetch(`${base}/api/drop/${jpgItem.id}/file?inline=1`);
  assert.match(jpgInline.headers.get('content-disposition'), /^inline;/);

  assert.equal((await fetch(`${base}/api/drop/${pngItem.id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } })).status, 200);
  assert.equal((await fetch(`${base}/api/drop/${jpgItem.id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } })).status, 200);

  // SVG upload -> forced attachment even with ?inline=1
  const svgRes = await fetch(`${base}/api/drop/file`, {
    method: 'POST',
    headers: {
      'X-Fleet-Action': '1',
      'X-Drop-Name': encodeURIComponent('evil.svg'),
      'X-Drop-Target': 'all',
      'X-Drop-From': 'Mac',
      'Content-Type': 'image/svg+xml',
    },
    body: '<svg><script>alert(1)</script></svg>',
  });
  assert.equal(svgRes.status, 201);
  const { item: svgItem } = await svgRes.json();
  assert.equal(svgItem.kind, 'file'); // NOT 'image'
  const dl = await fetch(`${base}/api/drop/${svgItem.id}/file?inline=1`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /^attachment;/);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');

  // Extend + Delete
  const extRes = await fetch(`${base}/api/drop/${textItem.id}/extend`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ hours: 24 }),
  });
  assert.equal(extRes.status, 200);
  const delRes = await fetch(`${base}/api/drop/${svgItem.id}`, {
    method: 'DELETE',
    headers: { 'X-Fleet-Action': '1' },
  });
  assert.equal(delRes.status, 200);
  const list = await (await fetch(`${base}/api/drop`)).json();
  assert.equal(list.items.length, 0);
  assert.equal(list.sent.length, 1);
  assert.equal(list.sent[0].id, textItem.id);
  assert.equal(list.stats.count, 0);
  assert.equal(list.stats.sentCount, 1);
});

test('drop multi-device registration, persistence, and client detection separate multiple Macs and phones', (t) => {
  const dir = tempDir(t);
  const targets = buildDropTargets({
    machines: [
      { id: 'mac', name: 'MacBook Air', type: 'local-mac' },
      { id: 'pc', name: 'Windows PC', type: 'remote-win', agentUrl: 'http://100.64.0.10:8787' },
    ],
  });
  assert.equal(targets.find((x) => x.id === 'pc')?.tailscaleIp, '100.64.0.10');

  const store = createDropStore({ dataDir: dir, targets });
  // Rename default iphone and register a 2nd phone + 2nd MacBook
  const renamed = store.upsertDevice({ id: 'iphone', name: "Alex's iPhone", kind: 'phone', tailscaleIp: '100.64.0.12' });
  assert.equal(renamed.id, 'iphone');
  assert.equal(renamed.name, "Alex's iPhone");

  const phone2 = store.upsertDevice({ name: 'Work Phone', kind: 'phone', tailscaleIp: '100.64.0.13' });
  assert.equal(phone2.id, 'work-phone');

  const mac2 = store.upsertDevice({ name: 'Studio Mac', kind: 'mac', tailscaleIp: '100.64.0.14' });
  assert.equal(mac2.id, 'studio-mac');

  assert.throws(() => store.upsertDevice({ id: 'all', name: 'Nope', kind: 'mac' }));
  assert.throws(() => store.upsertDevice({ name: '   ', kind: 'phone' }));

  // Dropping to newly registered devices works immediately
  const item = store.addText({ text: 'for work phone', target: 'work-phone', from: 'MacBook Air' });
  assert.equal(item.target, 'work-phone');

  // Persists across store reload
  const reloaded = createDropStore({ dataDir: dir, targets });
  assert.deepEqual(
    reloaded.getTargets().map((x) => x.id),
    ['all', 'iphone', 'mac', 'pc', 'work-phone', 'studio-mac']
  );
  assert.equal(reloaded.getTargets().find((x) => x.id === 'iphone')?.name, "Alex's iPhone");

  const peers = parseTailscaleStatus({
    Self: { HostName: 'MacBook Air', DNSName: 'macbook-tailscale.example.ts.net.', TailscaleIPs: ['100.64.0.11'], OS: 'macOS' },
    Peer: {
      p1: { HostName: 'localhost', DNSName: 'iphone-tailscale.example.ts.net.', TailscaleIPs: ['100.64.0.12'], OS: 'iOS' },
      p2: { HostName: 'iphone-work', DNSName: 'iphone-work.example.ts.net.', TailscaleIPs: ['100.64.0.13'], OS: 'iOS' },
      p3: { HostName: 'studio', DNSName: 'studio.example.ts.net.', TailscaleIPs: ['100.64.0.14'], OS: 'macOS' },
      p4: { HostName: 'unknown-mac', DNSName: 'guest-mac.example.ts.net.', TailscaleIPs: ['100.99.99.99'], OS: 'macOS' },
    },
  });

  // Peers are listed under their Tailscale name, not an OS hostname that predates a rename
  assert.equal(peers.byIp.get('100.99.99.99').suggestedName, 'guest-mac');

  const merged = reloaded.getTargets();
  assert.equal(detectClientDevice({ remoteAddress: '127.0.0.1', targets: merged, localMacId: 'mac', tailscalePeers: peers }).detectedDeviceId, 'mac');
  assert.equal(detectClientDevice({ remoteAddress: '127.0.0.1', forwardedFor: '100.64.0.11', targets: merged, localMacId: 'mac', tailscalePeers: peers }).detectedDeviceId, 'mac');
  assert.equal(detectClientDevice({ remoteAddress: '127.0.0.1', forwardedFor: '100.64.0.10', targets: merged, localMacId: 'mac', tailscalePeers: peers }).detectedDeviceId, 'pc');
  assert.equal(detectClientDevice({ remoteAddress: '127.0.0.1', forwardedFor: '100.64.0.12', targets: merged, localMacId: 'mac', tailscalePeers: peers }).detectedDeviceId, 'iphone');
  assert.equal(detectClientDevice({ remoteAddress: '127.0.0.1', forwardedFor: '100.64.0.13', targets: merged, localMacId: 'mac', tailscalePeers: peers }).detectedDeviceId, 'work-phone');
  assert.equal(detectClientDevice({ remoteAddress: '127.0.0.1', forwardedFor: '100.64.0.14', targets: merged, localMacId: 'mac', tailscalePeers: peers }).detectedDeviceId, 'studio-mac');
  // Unknown second Mac never collides with local Mac
  const unknownMac = detectClientDevice({ remoteAddress: '127.0.0.1', forwardedFor: '100.99.99.99', targets: merged, localMacId: 'mac', tailscalePeers: peers });
  assert.equal(unknownMac.detectedDeviceId, null);
  assert.equal(unknownMac.detectedClient?.kind, 'mac');

  // Custom devices can be removed; built-in devices cannot
  assert.equal(reloaded.removeDevice('mac'), false);
  assert.equal(reloaded.removeDevice('work-phone'), true);
});

test('Hub Drop HTTP API enforces per-device Tailscale isolation, blocks spoofing, and authorizes new peers', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  const dropDir = path.join(dir, 'drop');
  const tsStatusPath = path.join(dir, 'ts-status.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [
      { id: 'mac', type: 'local-mac', name: 'MacBook Air', tailscaleIp: '100.64.0.11', dnsName: 'macbook-tailscale.example.ts.net' },
      { id: 'pc', type: 'remote-win', name: 'Windows PC', agentUrl: 'http://100.64.0.10:8787', dnsName: 'pc-tailscale.example.ts.net' },
    ],
    drop: {
      devices: [
        { id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.12', dnsName: 'iphone-tailscale.example.ts.net' },
      ],
    },
  }));
  fs.writeFileSync(tsStatusPath, JSON.stringify({
    Self: { HostName: 'MacBook Air', DNSName: 'macbook-tailscale.example.ts.net.', TailscaleIPs: ['100.64.0.11', 'fd7a:115c:a1e0::11'], OS: 'macOS', Online: true },
    Peer: {
      p1: { HostName: 'localhost', DNSName: 'iphone-tailscale.example.ts.net.', TailscaleIPs: ['100.64.0.12', 'fd7a:115c:a1e0::12'], OS: 'iOS', Online: true },
      p2: { HostName: 'iphone-rex', DNSName: 'iphone-rex.example.ts.net.', TailscaleIPs: ['100.64.0.13'], OS: 'iOS', Online: false },
      p3: { HostName: 'studio', DNSName: 'studio.example.ts.net.', TailscaleIPs: ['100.64.0.14'], OS: 'macOS', Online: true },
    },
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env,
      FLEET_CONFIG: configPath,
      FLEET_PREFS: prefsPath,
      FLEET_DROP_DIR: dropDir,
      FLEET_TAILSCALE_STATUS_FILE: tsStatusPath,
      FLEET_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const xff = (ip) => ({ 'X-Forwarded-For': ip });

  // Loopback & Tailscale Self IP -> local mac
  assert.equal((await (await fetch(`${base}/api/drop`)).json()).detectedDeviceId, 'mac');
  assert.equal((await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.11') })).json()).detectedDeviceId, 'mac');
  // PC IP -> pc
  assert.equal((await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.10') })).json()).detectedDeviceId, 'pc');
  // iPhone IPv4 & IPv6 -> iphone
  assert.equal((await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.12') })).json()).detectedDeviceId, 'iphone');
  assert.equal((await (await fetch(`${base}/api/drop`, { headers: xff('fd7a:115c:a1e0::12') })).json()).detectedDeviceId, 'iphone');
  // X-Forwarded-For spoofing attempt (client prepended PC IP before proxy-appended iPhone IP) -> resolves to rightmost (iphone)
  assert.equal((await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.10, 100.64.0.12') })).json()).detectedDeviceId, 'iphone');

  // Unregistered peer (iphone-rex) is unauthorized and gets empty targets/items
  const unauthDrop = await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.13') })).json();
  assert.equal(unauthDrop.authorized, false);
  assert.equal(unauthDrop.detectedDeviceId, null);
  assert.deepEqual(unauthDrop.targets, []);
  assert.deepEqual(unauthDrop.items, []);

  // Unauthorized peer cannot self-register, list peers, or upload
  assert.equal((await fetch(`${base}/api/drop/peers`, { headers: xff('100.64.0.13') })).status, 403);
  assert.equal((await fetch(`${base}/api/drop/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.13') },
    body: JSON.stringify({ name: 'Rogue', kind: 'phone', claimThisDevice: true }),
  })).status, 403);
  assert.equal((await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.13') },
    body: JSON.stringify({ text: 'nope', target: 'pc' }),
  })).status, 403);

  // Mac sends a secret file to Windows PC and a shared text to All
  const pcFileRes = await fetch(`${base}/api/drop/file`, {
    method: 'POST',
    headers: {
      'X-Fleet-Action': '1',
      'X-Drop-Name': encodeURIComponent('pc-secret.txt'),
      'X-Drop-Target': 'pc',
      'Content-Type': 'text/plain',
    },
    body: 'top-secret-for-pc-only',
  });
  assert.equal(pcFileRes.status, 201);
  const { item: pcSecret } = await pcFileRes.json();

  const allTextRes = await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.12') },
    body: JSON.stringify({ text: 'for everyone', target: 'all' }),
  });
  assert.equal(allTextRes.status, 201);
  const { item: allItem } = await allTextRes.json();
  assert.equal(allItem.from, 'iPhone');

  // Windows PC sees BOTH pcSecret and allItem in inbox (and nothing in sent), and can download pcSecret
  const pcView = await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.10') })).json();
  assert.deepEqual(pcView.items.map((x) => x.id).sort(), [pcSecret.id, allItem.id].sort());
  assert.deepEqual(pcView.sent, []);
  assert.equal(pcView.stats.count, 2);
  assert.equal(pcView.stats.sentCount, 0);
  const pcDl = await fetch(`${base}/api/drop/${pcSecret.id}/file`, { headers: xff('100.64.0.10') });
  assert.equal(pcDl.status, 200);
  assert.equal(await pcDl.text(), 'top-secret-for-pc-only');

  // iPhone sees allItem in Sent (not duplicated in inbox) and pcSecret is completely hidden (404 on file/extend/delete, even with ?target=pc)
  const phoneView = await (await fetch(`${base}/api/drop?target=pc`, { headers: xff('100.64.0.12') })).json();
  assert.deepEqual(phoneView.items, []);
  assert.deepEqual(phoneView.sent.map((x) => x.id), [allItem.id]);
  assert.equal(phoneView.stats.count, 0);
  assert.equal(phoneView.stats.sentCount, 1);
  assert.equal((await fetch(`${base}/api/drop/${pcSecret.id}/file`, { headers: xff('100.64.0.12') })).status, 404);
  assert.equal((await fetch(`${base}/api/drop/${pcSecret.id}/extend`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.12') },
    body: JSON.stringify({ hours: 24 }),
  })).status, 404);
  assert.equal((await fetch(`${base}/api/drop/${pcSecret.id}`, {
    method: 'DELETE',
    headers: { 'X-Fleet-Action': '1', ...xff('100.64.0.12') },
  })).status, 404);

  // Unregistered peer cannot see even 'all' items or sent items or download files
  const unauthView = await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.13') })).json();
  assert.equal(unauthView.items.length, 0);
  assert.equal(unauthView.sent.length, 0);
  assert.equal((await fetch(`${base}/api/drop/${pcSecret.id}/file`, { headers: xff('100.64.0.13') })).status, 403);

  // Sender (Mac) sees allItem in inbox and pcSecret in Sent; can preview/download, extend, and delete pcSecret
  const macView = await (await fetch(`${base}/api/drop`)).json();
  assert.deepEqual(macView.items.map((x) => x.id), [allItem.id]);
  assert.deepEqual(macView.sent.map((x) => x.id), [pcSecret.id]);
  assert.equal(macView.stats.count, 1);
  assert.equal(macView.stats.sentCount, 1);
  const macSentDl = await fetch(`${base}/api/drop/${pcSecret.id}/file`);
  assert.equal(macSentDl.status, 200);
  assert.equal(await macSentDl.text(), 'top-secret-for-pc-only');
  assert.equal((await fetch(`${base}/api/drop/${pcSecret.id}/extend`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ pinned: true }),
  })).status, 200);
  assert.equal((await fetch(`${base}/api/drop/${pcSecret.id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } })).status, 200);

  // Authorized Mac lists unregistered Tailscale peers and authorizes Studio Mac
  const peersRes = await (await fetch(`${base}/api/drop/peers`)).json();
  assert.deepEqual(peersRes.peers.map((p) => p.tailscaleIp).sort(), ['100.64.0.13', '100.64.0.14']);
  const regMac = await fetch(`${base}/api/drop/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ name: 'Studio Mac', kind: 'mac', tailscaleIp: '100.64.0.14', dnsName: 'studio.example.ts.net' }),
  });
  assert.equal(regMac.status, 200);
  assert.equal((await regMac.json()).device.id, 'studio-mac');

  // Studio Mac is now authorized and sees drops sent to studio-mac and all
  const toM1 = await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ text: 'hello studio mac', target: 'studio-mac' }),
  });
  assert.equal(toM1.status, 201);
  const m1View = await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.14') })).json();
  assert.equal(m1View.authorized, true);
  assert.equal(m1View.detectedDeviceId, 'studio-mac');
  assert.equal(m1View.items.length, 2);
});

function decryptWebPushAes128Gcm(body, uaEcdh, authSecret) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const encrypted = body.subarray(21 + idlen);
  assert.ok(rs >= 4096);
  assert.equal(idlen, 65);

  const ecdhSecret = uaEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaEcdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const ciphertext = encrypted.subarray(0, encrypted.length - 16);
  const tag = encrypted.subarray(encrypted.length - 16);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  assert.equal(padded[end], 0x02);
  return padded.subarray(0, end);
}

test('Web Push crypto matches RFC 8291 Appendix A and signs verifiable VAPID ES256 JWTs', () => {
  // RFC 8291 Appendix A test vector
  const plaintext = 'When I grow up, I want to be a watermelon';
  const uaPublic = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  const asPrivate = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
  const authSecret = 'BTBZMqHH6r4Tts7J_aSIgg';
  const salt = 'DGv6ra1nlYgDCS1FRnbzlw';
  const expectedB64 =
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';

  const encrypted = encryptWebPushPayload(plaintext, { p256dh: uaPublic, auth: authSecret }, {
    salt,
    asPrivateKey: asPrivate,
  });
  assert.equal(encrypted.toString('base64url'), expectedB64);

  // VAPID ES256 JWT verification
  const vapid = generateVapidKeys();
  const header = createVapidAuthHeader({
    endpoint: 'https://web.push.apple.com/Q12345',
    subject: 'mailto:fleet@home-fleet.app',
    vapidKeys: vapid,
    nowSec: 1_700_000_000,
  });
  const m = header.match(/^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/);
  assert.ok(m);
  assert.equal(m[2], vapid.publicKey);
  const [h, p, s] = m[1].split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString('utf8')), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'mailto:fleet@home-fleet.app');
  assert.equal(claims.exp, 1_700_000_000 + 12 * 3600);
  assert.equal(
    crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: vapid.publicKeyObject, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')),
    true
  );

  // SSRF and malformed subscription validation
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const validKeys = { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  assert.doesNotThrow(() => validatePushSubscription({ endpoint: 'https://web.push.apple.com/abc', keys: validKeys }));
  for (const badEndpoint of [
    'http://web.push.apple.com/abc',
    'https://127.0.0.1/push',
    'https://localhost/push',
    'https://100.64.0.11/push',
    'https://192.168.1.5/push',
  ]) {
    assert.throws(() => validatePushSubscription({ endpoint: badEndpoint, keys: validKeys }), undefined, badEndpoint);
  }
  assert.throws(() => validatePushSubscription({ endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'short', auth: validKeys.auth } }));
});

test('Hub Web Push API subscribes per device, delivers encrypted pushes on Drop, and prunes 410s', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  const dropDir = path.join(dir, 'drop');
  const tsStatusPath = path.join(dir, 'ts-status.json');

  const receivedPushes = [];
  const pushServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    receivedPushes.push({ url: req.url, headers: req.headers, body });
    if (req.url === '/push/gone') {
      res.writeHead(410);
      res.end('Gone');
      return;
    }
    res.writeHead(201);
    res.end();
  });
  await new Promise((resolve) => pushServer.listen(0, '127.0.0.1', resolve));
  t.after(() => pushServer.close());
  const pushBase = `http://127.0.0.1:${pushServer.address().port}`;

  fs.writeFileSync(configPath, JSON.stringify({
    machines: [
      { id: 'mac', type: 'local-mac', name: 'MacBook Air', tailscaleIp: '100.64.0.11' },
      { id: 'pc', type: 'remote-win', name: 'Windows PC', agentUrl: 'http://100.64.0.10:8787' },
    ],
    drop: {
      devices: [{ id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.12' }],
    },
  }));
  fs.writeFileSync(tsStatusPath, JSON.stringify({
    Self: { HostName: 'MacBook Air', DNSName: 'macbook-tailscale.example.ts.net.', TailscaleIPs: ['100.64.0.11'], OS: 'macOS', Online: true },
    Peer: {
      p1: { HostName: 'localhost', DNSName: 'iphone-tailscale.example.ts.net.', TailscaleIPs: ['100.64.0.12'], OS: 'iOS', Online: true },
      p2: { HostName: 'rogue', DNSName: 'rogue.example.ts.net.', TailscaleIPs: ['100.64.0.13'], OS: 'iOS', Online: true },
    },
  }));

  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env,
      FLEET_CONFIG: configPath,
      FLEET_PREFS: prefsPath,
      FLEET_DROP_DIR: dropDir,
      FLEET_TAILSCALE_STATUS_FILE: tsStatusPath,
      FLEET_PORT: String(port),
      FLEET_ALLOW_LOCAL_PUSH: '1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const xff = (ip) => ({ 'X-Forwarded-For': ip });

  // Service worker served properly
  const swRes = await fetch(`${base}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('content-type'), /javascript/);
  assert.equal(swRes.headers.get('service-worker-allowed'), '/');

  // Unauthorized device blocked from push config/subscribe
  assert.equal((await fetch(`${base}/api/push/config`, { headers: xff('100.64.0.13') })).status, 403);

  const cfgRes = await fetch(`${base}/api/push/config`, { headers: xff('100.64.0.12') });
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.deviceId, 'iphone');
  assert.ok(cfg.vapidPublicKey.length >= 80);

  // Subscribe iPhone (live + stale 410) and PC
  const makeClientKeys = () => {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const auth = crypto.randomBytes(16);
    return { ecdh, auth, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  };
  const iphone = makeClientKeys();
  const pc = makeClientKeys();

  assert.equal((await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.12') },
    body: JSON.stringify({ subscription: { endpoint: `${pushBase}/push/iphone`, keys: iphone.keys } }),
  })).status, 200);
  assert.equal((await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.12') },
    body: JSON.stringify({ subscription: { endpoint: `${pushBase}/push/gone`, keys: iphone.keys } }),
  })).status, 200);
  assert.equal((await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.10') },
    body: JSON.stringify({ subscription: { endpoint: `${pushBase}/push/pc`, keys: pc.keys } }),
  })).status, 200);

  // Mac sends text targeted to iPhone -> only iPhone endpoints receive it, and /push/gone is pruned
  assert.equal((await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ text: 'Check this link https://example.com', target: 'iphone' }),
  })).status, 201);

  for (let i = 0; i < 20 && receivedPushes.length < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.deepEqual(receivedPushes.map((p) => p.url).sort(), ['/push/gone', '/push/iphone']);
  const iphonePush = receivedPushes.find((p) => p.url === '/push/iphone');
  assert.equal(iphonePush.headers['content-encoding'], 'aes128gcm');
  assert.equal(iphonePush.headers.urgency, 'high');
  assert.match(iphonePush.headers.authorization, /^vapid t=/);

  const decrypted = JSON.parse(decryptWebPushAes128Gcm(iphonePush.body, iphone.ecdh, iphone.auth).toString('utf8'));
  assert.equal(decrypted.title, 'Drop from MacBook Air');
  assert.equal(decrypted.body, 'New text');
  assert.equal(decrypted.url, '/#/drop');
  assert.equal(decrypted.badge, 1);

  // Stale 410 subscription was automatically pruned
  const cfgAfter = await (await fetch(`${base}/api/push/config`, { headers: xff('100.64.0.12') })).json();
  assert.equal(cfgAfter.subscribedCount, 1);

  // iPhone sends file to All -> PC receives it, iPhone (sender) does NOT
  receivedPushes.length = 0;
  assert.equal((await fetch(`${base}/api/drop/file`, {
    method: 'POST',
    headers: {
      'X-Fleet-Action': '1',
      'X-Drop-Name': encodeURIComponent('photo.png'),
      'X-Drop-Target': 'all',
      'Content-Type': 'image/png',
      ...xff('100.64.0.12'),
    },
    body: Buffer.from('fake-png-body'),
  })).status, 201);

  for (let i = 0; i < 20 && receivedPushes.length < 1; i += 1) {
    await new Promise((r) => setTimeout(r, 30));
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(receivedPushes.map((p) => p.url), ['/push/pc']);
  const pcDecrypted = JSON.parse(decryptWebPushAes128Gcm(receivedPushes[0].body, pc.ecdh, pc.auth).toString('utf8'));
  assert.equal(pcDecrypted.title, 'Drop from iPhone');
  assert.equal(pcDecrypted.body, 'New image');

  // Test notification endpoint + unsubscribe
  receivedPushes.length = 0;
  const testRes = await fetch(`${base}/api/push/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.12') },
    body: JSON.stringify({ endpoint: `${pushBase}/push/iphone` }),
  });
  assert.equal(testRes.status, 200);
  assert.equal((await testRes.json()).sent, 1);
  assert.equal(receivedPushes.length, 1);

  const unsubRes = await fetch(`${base}/api/push/unsubscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.12') },
    body: JSON.stringify({ endpoint: `${pushBase}/push/iphone` }),
  });
  assert.equal(unsubRes.status, 200);
  assert.equal((await unsubRes.json()).subscribedCount, 0);
});

test('web Drop UI script parses cleanly and stages dropped, pasted, and picked files for confirmation', () => {
  const htmlText = fs.readFileSync(fileURLToPath(new URL('../hub/public/index.html', import.meta.url)), 'utf8');
  const scriptMatch = htmlText.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'expected inline <script> in hub/public/index.html');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const js = scriptMatch[1];
  assert.match(js, /if \(e\.target\.id === 'dropFileInput'[\s\S]*?stageDropFiles\(files\);/);
  assert.match(js, /document\.addEventListener\('paste'[\s\S]*?stageDropFiles\(named\);/);
  assert.match(js, /document\.addEventListener\('drop'[\s\S]*?stageDropFiles\(files\);/);
  assert.match(js, /'drop-staged-send': \(\) => void sendStagedDrop\(\)/);
  assert.match(js, /'drop-staged-cancel': \(\) => clearStagedDrop\(\)/);
  assert.match(js, /'drop-staged-remove': \(id\) => removeStagedDrop\(id\)/);
  assert.match(js, /data-act="drop-staged-send"/);
  assert.match(js, /id="dropTargetSelect"/);
  assert.match(js, /function sortedSentDropItems\(\)/);
  assert.match(js, /data-key="drop-sec-sent"/);
  assert.match(js, /data-key="drop-sent-list"/);
  assert.match(js, /function findDropItem\(id\)/);
  assert.match(js, /'drop-secret-toggle':/);
  assert.match(js, /'drop-secret-reveal':/);
  assert.match(js, /'drop-secret-copy':/);
  assert.match(js, /function clearAllRevealedSecrets\(\)/);
  assert.match(js, /function isBrowserWebAuthnContext\(\)/);
  assert.match(js, /'drop-webauthn-enable':/);
  assert.match(js, /'drop-webauthn-disable':/);

  // Confirmations, power/timer controls, and Drop devices do not push layout down.
  assert.doesNotMatch(htmlText, /class="head-confirm"/);
  assert.doesNotMatch(htmlText, /class="machine-confirm"/);
  assert.match(js, /function powerControl\(m\)/);
  assert.match(js, /function timerControl\(m\)/);
  assert.match(js, /class="pop-menu"/);
  assert.match(js, /class="pop-panel"/);
  assert.match(js, /class="confirm-inline"/);
  assert.match(js, /class="card-foot-confirm"/);
  assert.match(htmlText, /\.device-panel\s*\{[\s\S]*?position:\s*absolute;/);
});

test('each machine and service gets its own steady color', () => {
  const page = fs.readFileSync(fileURLToPath(new URL('../hub/public/index.html', import.meta.url)), 'utf8');
  const code = page.match(/const HUES = [\s\S]*?(?=\nfunction serviceLogo)/)[0];
  const { HUES, machineHue, serviceHue } = new Function('isPc', 'machines', `${code}\nreturn { HUES, machineHue, serviceHue };`)((m) => m.kind === 'windows', () => []);
  for (const hue of HUES) assert.ok(page.includes(`[data-hue="${hue}"] { --hue:`), `${hue} is in the stylesheet`);

  const list = [{ id: 'air', kind: 'mac' }, { id: 'pc', kind: 'windows' }, { id: 'studio', kind: 'mac' }];
  assert.deepEqual(list.map((m) => machineHue(m, list)), ['sky', 'violet', 'pink']);
  assert.equal(machineHue(list[1], [list[1]]), 'violet');
  const many = Array.from({ length: 7 }, (_, i) => ({ id: `m${i}`, kind: 'mac' }));
  assert.equal(new Set(many.slice(0, HUES.length).map((m) => machineHue(m, many))).size, HUES.length);
  assert.ok(HUES.includes(machineHue(many[6], many)));

  // Fleet.app's self-test has the same ones, so the two stay alike.
  const services = [['pc:lumex-browser', 'lumex'], ['railway-shop', 'railway'], ['railway-api', 'railway'], ['cloudflare-site', 'cloudflare']];
  assert.deepEqual(services.map(([id, icon]) => serviceHue({ id, icon })), ['pink', 'pink', 'blue', 'sky']);
  const spread = new Set(Array.from({ length: 40 }, (_, i) => serviceHue({ id: `railway-app-${i}`, icon: 'railway' })));
  assert.deepEqual([...spread].sort(), [...HUES].sort());
});

function listAllFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function makeWebAuthnAuthenticatorData({ rpId, flags = 0x05, signCount = 0, credentialIdBuf = null }) {
  const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
  const header = Buffer.alloc(37);
  rpIdHash.copy(header, 0);
  header.writeUInt8(flags, 32);
  header.writeUInt32BE(signCount, 33);
  if (credentialIdBuf) {
    const aaguid = Buffer.alloc(16, 0);
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(credentialIdBuf.length, 0);
    return Buffer.concat([header, aaguid, lenBuf, credentialIdBuf]);
  }
  return header;
}

function makeWebAuthnAssertion({ credentialId, privateKey, alg, challenge, origin, rpId, flags = 0x05, signCount = 0, type = 'webauthn.get' }) {
  const clientDataBuf = Buffer.from(JSON.stringify({ type, challenge, origin }), 'utf8');
  const authDataBuf = makeWebAuthnAuthenticatorData({ rpId, flags, signCount });
  const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authDataBuf, clientDataHash]);
  const signature = alg === -257
    ? crypto.sign('sha256', signedData, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING })
    : crypto.sign('sha256', signedData, privateKey);
  return {
    id: credentialId,
    clientDataJSON: clientDataBuf.toString('base64url'),
    authenticatorData: authDataBuf.toString('base64url'),
    signature: signature.toString('base64url'),
  };
}

test('Drop Secret mode enforces memory-only storage, isolation, retry/ack, expiry, restart loss, revoke, and device removal', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  const dropDir = path.join(dir, 'drop');
  const tsStatusPath = path.join(dir, 'ts-status.json');

  const receivedPushes = [];
  const pushServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    receivedPushes.push({ url: req.url, body: Buffer.concat(chunks) });
    res.writeHead(201);
    res.end();
  });
  await new Promise((resolve) => pushServer.listen(0, '127.0.0.1', resolve));
  t.after(() => pushServer.close());
  const pushBase = `http://127.0.0.1:${pushServer.address().port}`;

  fs.writeFileSync(configPath, JSON.stringify({
    machines: [
      { id: 'mac', type: 'local-mac', name: 'MacBook Air', tailscaleIp: '100.64.0.11' },
      { id: 'pc', type: 'remote-win', name: 'Windows PC', agentUrl: 'http://100.64.0.10:8787' },
    ],
    drop: {
      devices: [{ id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.12' }],
    },
  }));
  fs.writeFileSync(tsStatusPath, JSON.stringify({
    Self: { HostName: 'MacBook Air', DNSName: 'macbook.example.ts.net.', TailscaleIPs: ['100.64.0.11'], OS: 'macOS', Online: true },
    Peer: {
      p1: { HostName: 'iPhone', DNSName: 'iphone.example.ts.net.', TailscaleIPs: ['100.64.0.12'], OS: 'iOS', Online: true },
      p2: { HostName: 'PC', DNSName: 'pc.example.ts.net.', TailscaleIPs: ['100.64.0.10'], OS: 'Windows', Online: true },
    },
  }));

  const spawnHub = async (port, extraEnv = {}) => {
    const proc = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
      env: {
        ...process.env,
        FLEET_CONFIG: configPath,
        FLEET_PREFS: prefsPath,
        FLEET_DROP_DIR: dropDir,
        FLEET_TAILSCALE_STATUS_FILE: tsStatusPath,
        FLEET_PORT: String(port),
        FLEET_ALLOW_LOCAL_PUSH: '1',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await once(proc.stdout, 'data');
    return proc;
  };

  const port = await freePort();
  let hub = await spawnHub(port, { FLEET_MAX_PENDING_SECRETS: '3' });
  t.after(() => { try { hub.kill(); } catch {} });

  const base = `http://127.0.0.1:${port}`;
  const xff = (ip) => ({ 'X-Forwarded-For': ip });
  const headersMac = { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' };
  const headersIphone = { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.12') };
  const headersPc = { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.64.0.10') };

  // Subscribe iPhone to Web Push to verify secret push payload leaks nothing
  const iphoneEcdh = crypto.createECDH('prime256v1');
  iphoneEcdh.generateKeys();
  const iphoneAuth = crypto.randomBytes(16);
  assert.equal((await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: headersIphone,
    body: JSON.stringify({
      subscription: {
        endpoint: `${pushBase}/push/iphone`,
        keys: { p256dh: iphoneEcdh.getPublicKey().toString('base64url'), auth: iphoneAuth.toString('base64url') },
      },
    }),
  })).status, 200);

  // Target validation: all, missing, unknown, self, empty/whitespace, >16KB all rejected
  for (const badBody of [
    { text: 'abc', target: 'all', secret: true },
    { text: 'abc', secret: true },
    { text: 'abc', target: 'unknown-device', secret: true },
    { text: 'abc', target: 'mac', secret: true }, // self
    { text: '   \n\t  ', target: 'iphone', secret: true },
    { text: '', target: 'iphone', secret: true },
  ]) {
    const r = await fetch(`${base}/api/drop/text`, { method: 'POST', headers: headersMac, body: JSON.stringify(badBody) });
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }
  const tooBigRes = await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: headersMac,
    body: JSON.stringify({ text: 'A'.repeat(16 * 1024 + 1), target: 'iphone', secret: true }),
  });
  assert.equal(tooBigRes.status, 413);

  // Open SSE stream for iPhone to verify SSE contains no text or size
  const sseCtrl = new AbortController();
  const sseRes = await fetch(`${base}/api/drop/events`, { headers: xff('100.64.0.12'), signal: sseCtrl.signal });
  const sseReader = sseRes.body.getReader();
  const sseDecoder = new TextDecoder();
  await sseReader.read(); // initial snapshot

  // Send a secret with leading/trailing spaces and newlines (must be preserved verbatim!)
  const secretPlaintext = '  s3cr3t-token-XYZ-98765\nsecond line  ';
  const postRes = await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: headersMac,
    body: JSON.stringify({ text: secretPlaintext, target: 'iphone', secret: true }),
  });
  assert.equal(postRes.status, 201);
  const postRaw = await postRes.text();
  assert.ok(!postRaw.includes('s3cr3t-token-XYZ-98765'));
  const { item: secretMeta } = JSON.parse(postRaw);
  assert.equal(secretMeta.kind, 'secret');
  assert.equal(secretMeta.text, null);
  assert.equal(secretMeta.size, null);
  assert.equal(secretMeta.target, 'iphone');
  assert.equal(secretMeta.fromDeviceId, 'mac');

  // Verify SSE event has metadata only (no secret text, no size, totalBytes == 0)
  const { value: sseChunk } = await sseReader.read();
  const sseText = sseDecoder.decode(sseChunk);
  sseCtrl.abort();
  assert.ok(sseText.includes(secretMeta.id));
  assert.ok(!sseText.includes('s3cr3t-token-XYZ-98765'));
  const sseDataLine = sseText.split('\n').find((l) => l.startsWith('data: '));
  const ssePayload = JSON.parse(sseDataLine.slice(6));
  assert.equal(ssePayload.items[0].text, null);
  assert.equal(ssePayload.items[0].size, null);
  assert.equal(ssePayload.stats.totalBytes, 0);

  // Verify push payload says "New secret" and leaks no plaintext or size
  for (let i = 0; i < 20 && receivedPushes.length < 1; i += 1) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(receivedPushes.length, 1);
  const pushPlain = decryptWebPushAes128Gcm(receivedPushes[0].body, iphoneEcdh, iphoneAuth).toString('utf8');
  assert.ok(!pushPlain.includes('s3cr3t-token-XYZ-98765'));
  const pushJson = JSON.parse(pushPlain);
  assert.equal(pushJson.body, 'New secret');
  assert.equal(pushJson.kind, 'secret');

  // Verify NO plaintext exists anywhere under dropDir on disk
  for (const filePath of listAllFilesRecursive(dropDir)) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(!content.includes('s3cr3t-token-XYZ-98765'), `secret leaked into ${filePath}`);
    assert.ok(!content.includes(secretMeta.id), `secret metadata leaked into ${filePath}`);
  }

  // Verify GET /api/drop for recipient (iPhone), sender (Mac), and third device (PC)
  const iphoneListRaw = await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.12') })).text();
  assert.ok(!iphoneListRaw.includes('s3cr3t-token-XYZ-98765'));
  const iphoneList = JSON.parse(iphoneListRaw);
  assert.equal(iphoneList.items.length, 1);
  assert.equal(iphoneList.items[0].id, secretMeta.id);
  assert.equal(iphoneList.items[0].text, null);
  assert.equal(iphoneList.items[0].size, null);
  assert.equal(iphoneList.stats.totalBytes, 0);

  const macList = await (await fetch(`${base}/api/drop`)).json();
  assert.equal(macList.items.length, 0);
  assert.equal(macList.sent.length, 1);
  assert.equal(macList.sent[0].id, secretMeta.id);
  assert.equal(macList.sent[0].text, null);
  assert.equal(macList.sent[0].size, null);
  assert.equal(macList.stats.totalBytes, 0);

  const pcList = await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.10') })).json();
  assert.equal(pcList.items.length, 0);
  assert.equal(pcList.sent.length, 0);

  // Extend and Pin return 400 for secrets (for sender and recipient)
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/extend`, { method: 'POST', headers: headersIphone, body: JSON.stringify({ hours: 24 }) })).status, 400);
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/extend`, { method: 'POST', headers: headersMac, body: JSON.stringify({ pinned: true }) })).status, 400);
  // Third device gets 404 on extend/reveal/ack/delete
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/extend`, { method: 'POST', headers: headersPc, body: JSON.stringify({ hours: 24 }) })).status, 404);
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/reveal`, { method: 'POST', headers: headersPc, body: '{}' })).status, 404);
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/ack`, { method: 'POST', headers: headersPc })).status, 404);
  // Sender CANNOT reveal or ack their own sent secret
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/reveal`, { method: 'POST', headers: headersMac, body: '{}' })).status, 404);
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/ack`, { method: 'POST', headers: headersMac })).status, 404);
  // Missing X-Fleet-Action guard -> 403
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/reveal`, { method: 'POST', headers: xff('100.64.0.12'), body: '{}' })).status, 403);

  // Recipient reveal is retryable before ack and preserves exact whitespace + sets Cache-Control: no-store
  const rev1 = await fetch(`${base}/api/drop/${secretMeta.id}/reveal`, { method: 'POST', headers: headersIphone, body: '{}' });
  assert.equal(rev1.status, 200);
  assert.match(rev1.headers.get('cache-control') || '', /no-store/);
  assert.equal((await rev1.json()).text, secretPlaintext);

  const rev2 = await fetch(`${base}/api/drop/${secretMeta.id}/reveal`, { method: 'POST', headers: headersIphone, body: '{}' });
  assert.equal(rev2.status, 200);
  assert.equal((await rev2.json()).text, secretPlaintext);

  // Ack deletes it; subsequent reveal returns 404
  const ackRes = await fetch(`${base}/api/drop/${secretMeta.id}/ack`, { method: 'POST', headers: headersIphone });
  assert.equal(ackRes.status, 200);
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/reveal`, { method: 'POST', headers: headersIphone, body: '{}' })).status, 404);
  assert.equal((await fetch(`${base}/api/drop/${secretMeta.id}/ack`, { method: 'POST', headers: headersIphone })).status, 404);

  // Revoke (DELETE) works for sender
  const { item: revokeItem } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: headersMac, body: JSON.stringify({ text: 'revoke-me', target: 'iphone', secret: true }),
  })).json();
  assert.equal((await fetch(`${base}/api/drop/${revokeItem.id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } })).status, 200);
  assert.equal((await fetch(`${base}/api/drop/${revokeItem.id}/reveal`, { method: 'POST', headers: headersIphone, body: '{}' })).status, 404);

  // Pending cap (maxPendingSecrets = 3)
  const capIds = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await fetch(`${base}/api/drop/text`, {
      method: 'POST', headers: headersMac, body: JSON.stringify({ text: `cap-${i}`, target: 'iphone', secret: true }),
    });
    assert.equal(r.status, 201);
    capIds.push((await r.json()).item.id);
  }
  const overCap = await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: headersMac, body: JSON.stringify({ text: 'cap-overflow', target: 'iphone', secret: true }),
  });
  assert.equal(overCap.status, 429);
  for (const id of capIds) {
    await fetch(`${base}/api/drop/${id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } });
  }

  // Removing a custom device drops its pending secrets
  const addDevRes = await fetch(`${base}/api/drop/devices`, {
    method: 'POST', headers: headersMac,
    body: JSON.stringify({ name: 'Temp Tablet', kind: 'tablet', tailscaleIp: '100.99.88.77' }),
  });
  const { device: tempDev } = await addDevRes.json();
  const { item: devSecret } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: headersMac, body: JSON.stringify({ text: 'for-temp-tablet', target: tempDev.id, secret: true }),
  })).json();
  assert.equal((await fetch(`${base}/api/drop/devices/${tempDev.id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } })).status, 200);
  // Even if re-created with same id, old secret is gone
  await fetch(`${base}/api/drop/devices`, {
    method: 'POST', headers: headersMac,
    body: JSON.stringify({ id: tempDev.id, name: 'Temp Tablet 2', kind: 'tablet', tailscaleIp: '100.99.88.77' }),
  });
  assert.equal((await fetch(`${base}/api/drop/${devSecret.id}/reveal`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.99.88.77') }, body: '{}',
  })).status, 404);

  // Pointing a device id at another machine drops the secrets waiting for it
  const { item: rebindSecret } = await (await fetch(`${base}/api/drop/secret`, {
    method: 'POST', headers: headersMac, body: JSON.stringify({ text: 'for-old-machine', target: tempDev.id }),
  })).json();
  assert.equal(rebindSecret.kind, 'secret'); // /secret never stores a normal item, even without the flag
  assert.equal(rebindSecret.text, null);
  assert.equal((await fetch(`${base}/api/drop/devices`, {
    method: 'POST', headers: headersMac,
    body: JSON.stringify({ id: tempDev.id, name: 'Temp Tablet 2', kind: 'tablet', tailscaleIp: '100.99.88.78' }),
  })).status, 200);
  assert.equal((await fetch(`${base}/api/drop/${rebindSecret.id}/reveal`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', ...xff('100.99.88.78') }, body: '{}',
  })).status, 404);

  // Send a regular text AND a secret, then restart Hub -> regular survives, secret is lost!
  const { item: normalItem } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: headersMac, body: JSON.stringify({ text: 'persisted-normal', target: 'iphone' }),
  })).json();
  const { item: restartSecret } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: headersMac, body: JSON.stringify({ text: 'ephemeral-secret', target: 'iphone', secret: true }),
  })).json();

  hub.kill();
  await once(hub, 'exit');
  hub = await spawnHub(port, { FLEET_SECRET_TTL_MS: '180' });

  const afterRestart = await (await fetch(`${base}/api/drop`, { headers: xff('100.64.0.12') })).json();
  assert.deepEqual(afterRestart.items.map((x) => x.id), [normalItem.id]);
  assert.equal((await fetch(`${base}/api/drop/${restartSecret.id}/reveal`, { method: 'POST', headers: headersIphone, body: '{}' })).status, 404);

  // Prompt expiry at short TTL (180ms)
  const { item: expSecret } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: headersMac, body: JSON.stringify({ text: 'short-lived', target: 'iphone', secret: true }),
  })).json();
  assert.equal((await fetch(`${base}/api/drop/${expSecret.id}/reveal`, { method: 'POST', headers: headersIphone, body: '{}' })).status, 200);
  await new Promise((r) => setTimeout(r, 260));
  assert.equal((await fetch(`${base}/api/drop/${expSecret.id}/reveal`, { method: 'POST', headers: headersIphone, body: '{}' })).status, 404);
});

test('Drop WebAuthn enforces ES256 and RS256 verification, rejects attacks, and requires assertion to unenroll', async (t) => {
  // Unit check: resolveWebAuthnOrigin rejects non-loopback forwarded headers, IP hosts, and http
  assert.equal(resolveWebAuthnOrigin({
    socket: { remoteAddress: '100.64.0.12' },
    headers: { 'x-forwarded-host': 'studio.example.ts.net', 'x-forwarded-proto': 'https' },
  }), null);
  assert.equal(resolveWebAuthnOrigin({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-host': '100.64.0.11', 'x-forwarded-proto': 'https' },
  }), null);
  assert.equal(resolveWebAuthnOrigin({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-host': 'studio.example.ts.net', 'x-forwarded-proto': 'http' },
  }), null);
  assert.deepEqual(resolveWebAuthnOrigin({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-host': 'studio.example.ts.net', 'x-forwarded-proto': 'https' },
  }), { origin: 'https://studio.example.ts.net', rpId: 'studio.example.ts.net' });

  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  const dropDir = path.join(dir, 'drop');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [
      { id: 'mac', type: 'local-mac', name: 'MacBook Air', tailscaleIp: '100.64.0.11' },
      { id: 'pc', type: 'remote-win', name: 'Windows PC', agentUrl: 'http://100.64.0.10:8787' },
    ],
    drop: {
      devices: [{ id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.12' }],
    },
  }));

  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: prefsPath, FLEET_DROP_DIR: dropDir, FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const rpId = 'studio.example.ts.net';
  const origin = `https://${rpId}`;
  const proxyHeaders = (ip) => ({
    'Content-Type': 'application/json',
    'X-Fleet-Action': '1',
    'X-Forwarded-For': ip,
    'X-Forwarded-Host': rpId,
    'X-Forwarded-Proto': 'https',
    Origin: origin,
  });
  const macHeaders = { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' };
  const iphoneHttps = proxyHeaders('100.64.0.12');
  const pcHttps = proxyHeaders('100.64.0.10');

  // Local Hub Mac is NOT allowed to enroll in browser WebAuthn
  assert.equal((await fetch(`${base}/api/drop/webauthn/register/options`, {
    method: 'POST', headers: proxyHeaders('100.64.0.11'), body: '{}',
  })).status, 400);
  // Plain HTTP (no X-Forwarded-Host) cannot enroll
  assert.equal((await fetch(`${base}/api/drop/webauthn/register/options`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', 'X-Forwarded-For': '100.64.0.12' }, body: '{}',
  })).status, 400);

  // 1. Register iPhone with ES256 (P-256)
  const ecPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecCredIdBuf = crypto.randomBytes(32);
  const ecCredId = ecCredIdBuf.toString('base64url');
  const regOptRes = await fetch(`${base}/api/drop/webauthn/register/options`, { method: 'POST', headers: iphoneHttps, body: '{}' });
  assert.equal(regOptRes.status, 200);
  const { options: regOpts } = await regOptRes.json();
  assert.equal(regOpts.rp.id, rpId);
  assert.equal(regOpts.authenticatorSelection.userVerification, 'required');

  const regVerifyRes = await fetch(`${base}/api/drop/webauthn/register/verify`, {
    method: 'POST',
    headers: iphoneHttps,
    body: JSON.stringify({
      credential: {
        id: ecCredId,
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: regOpts.challenge, origin })).toString('base64url'),
        authenticatorData: makeWebAuthnAuthenticatorData({ rpId, flags: 0x45, signCount: 0, credentialIdBuf: ecCredIdBuf }).toString('base64url'),
        publicKey: ecPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        publicKeyAlgorithm: -7,
      },
    }),
  });
  assert.equal(regVerifyRes.status, 200);
  // A second credential cannot be added without turning the first one off
  assert.equal((await fetch(`${base}/api/drop/webauthn/register/options`, { method: 'POST', headers: iphoneHttps, body: '{}' })).status, 409);

  // Check webauthn.json permissions (0600) and public-only storage
  const webauthnPath = path.join(dropDir, 'webauthn.json');
  assert.equal(fs.statSync(webauthnPath).mode & 0o777, 0o600);
  const storedText = fs.readFileSync(webauthnPath, 'utf8');
  assert.ok(!storedText.includes('PRIVATE'));

  // 2. Register PC with RS256 (Windows Hello)
  const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaCredIdBuf = crypto.randomBytes(32);
  const rsaCredId = rsaCredIdBuf.toString('base64url');
  const pcRegOpts = (await (await fetch(`${base}/api/drop/webauthn/register/options`, { method: 'POST', headers: pcHttps, body: '{}' })).json()).options;
  const pcRegVerify = await fetch(`${base}/api/drop/webauthn/register/verify`, {
    method: 'POST',
    headers: pcHttps,
    body: JSON.stringify({
      credential: {
        id: rsaCredId,
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: pcRegOpts.challenge, origin })).toString('base64url'),
        authenticatorData: makeWebAuthnAuthenticatorData({ rpId, flags: 0x45, signCount: 1, credentialIdBuf: rsaCredIdBuf }).toString('base64url'),
        publicKey: rsaPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        publicKeyAlgorithm: -257,
      },
    }),
  });
  assert.equal(pcRegVerify.status, 200);

  // Send two secrets to iPhone and one to PC
  const { item: secA } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: macHeaders, body: JSON.stringify({ text: 'secret-A-es256', target: 'iphone', secret: true }),
  })).json();
  const { item: secB } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: macHeaders, body: JSON.stringify({ text: 'secret-B-es256', target: 'iphone', secret: true }),
  })).json();
  const { item: secPc } = await (await fetch(`${base}/api/drop/text`, {
    method: 'POST', headers: macHeaders, body: JSON.stringify({ text: 'secret-PC-rs256', target: 'pc', secret: true }),
  })).json();

  // Reveal without assertion fails with 403 WEBAUTHN_REQUIRED
  const noAssert = await fetch(`${base}/api/drop/${secA.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: '{}' });
  assert.equal(noAssert.status, 403);
  assert.equal((await noAssert.json()).code, 'WEBAUTHN_REQUIRED');

  const getChallenge = async (secretId, headers) => {
    const r = await fetch(`${base}/api/drop/${secretId}/challenge`, { method: 'POST', headers, body: '{}' });
    assert.equal(r.status, 200);
    return (await r.json()).options.challenge;
  };

  // Failure: wrong challenge
  const wrongChal = makeWebAuthnAssertion({ credentialId: ecCredId, privateKey: ecPair.privateKey, alg: -7, challenge: 'not-a-real-challenge', origin, rpId });
  assert.equal((await fetch(`${base}/api/drop/${secA.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: wrongChal }) })).status, 403);

  // Failure: wrong secret id (challenge bound to secA used for secB)
  const chForA = await getChallenge(secA.id, iphoneHttps);
  const wrongSecretAssert = makeWebAuthnAssertion({ credentialId: ecCredId, privateKey: ecPair.privateKey, alg: -7, challenge: chForA, origin, rpId });
  assert.equal((await fetch(`${base}/api/drop/${secB.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: wrongSecretAssert }) })).status, 403);

  // Failure: wrong origin in clientDataJSON
  const chOrigin = await getChallenge(secA.id, iphoneHttps);
  const badOriginAssert = makeWebAuthnAssertion({ credentialId: ecCredId, privateKey: ecPair.privateKey, alg: -7, challenge: chOrigin, origin: 'https://evil.example', rpId });
  assert.equal((await fetch(`${base}/api/drop/${secA.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: badOriginAssert }) })).status, 403);

  // Failure: missing UV flag (UP=1, UV=0 -> 0x01)
  const chNoUv = await getChallenge(secA.id, iphoneHttps);
  const noUvAssert = makeWebAuthnAssertion({ credentialId: ecCredId, privateKey: ecPair.privateKey, alg: -7, challenge: chNoUv, origin, rpId, flags: 0x01 });
  assert.equal((await fetch(`${base}/api/drop/${secA.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: noUvAssert }) })).status, 403);

  // Failure: wrong device credential (PC's credential used by iPhone)
  const chWrongDev = await getChallenge(secA.id, iphoneHttps);
  const wrongDevAssert = makeWebAuthnAssertion({ credentialId: rsaCredId, privateKey: rsaPair.privateKey, alg: -257, challenge: chWrongDev, origin, rpId });
  assert.equal((await fetch(`${base}/api/drop/${secA.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: wrongDevAssert }) })).status, 403);

  // Failure: PC cannot get challenge for iPhone's secret (404)
  assert.equal((await fetch(`${base}/api/drop/${secA.id}/challenge`, { method: 'POST', headers: pcHttps, body: '{}' })).status, 404);

  // Success: ES256 reveal + Replay rejected!
  const chOk = await getChallenge(secA.id, iphoneHttps);
  const okAssert = makeWebAuthnAssertion({ credentialId: ecCredId, privateKey: ecPair.privateKey, alg: -7, challenge: chOk, origin, rpId });
  const revOk = await fetch(`${base}/api/drop/${secA.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: okAssert }) });
  assert.equal(revOk.status, 200);
  assert.equal((await revOk.json()).text, 'secret-A-es256');
  // Replaying the exact same assertion fails (single-use challenge consumed)
  const replay = await fetch(`${base}/api/drop/${secA.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: okAssert }) });
  assert.equal(replay.status, 403);

  // Success: RS256 (Windows Hello) reveal on PC
  const chPc = await getChallenge(secPc.id, pcHttps);
  const pcAssert = makeWebAuthnAssertion({ credentialId: rsaCredId, privateKey: rsaPair.privateKey, alg: -257, challenge: chPc, origin, rpId, signCount: 2 });
  const pcRev = await fetch(`${base}/api/drop/${secPc.id}/reveal`, { method: 'POST', headers: pcHttps, body: JSON.stringify({ assertion: pcAssert }) });
  assert.equal(pcRev.status, 200);
  assert.equal((await pcRev.json()).text, 'secret-PC-rs256');

  // Enrollment removal requires a valid WebAuthn assertion
  assert.equal((await fetch(`${base}/api/drop/webauthn/unenroll/verify`, { method: 'POST', headers: iphoneHttps, body: '{}' })).status, 403);
  const unenrollOptRes = await fetch(`${base}/api/drop/webauthn/unenroll/options`, { method: 'POST', headers: iphoneHttps, body: '{}' });
  assert.equal(unenrollOptRes.status, 200);
  const unenrollChallenge = (await unenrollOptRes.json()).options.challenge;
  // Invalid (missing UV) unenroll fails and leaves enrollment intact
  const badUnenroll = makeWebAuthnAssertion({ credentialId: ecCredId, privateKey: ecPair.privateKey, alg: -7, challenge: unenrollChallenge, origin, rpId, flags: 0x01 });
  assert.equal((await fetch(`${base}/api/drop/webauthn/unenroll/verify`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: badUnenroll }) })).status, 403);
  assert.equal((await (await fetch(`${base}/api/drop/webauthn/status`, { headers: iphoneHttps })).json()).enrolled, true);

  // Valid unenroll succeeds
  const unenrollChallenge2 = (await (await fetch(`${base}/api/drop/webauthn/unenroll/options`, { method: 'POST', headers: iphoneHttps, body: '{}' })).json()).options.challenge;
  const goodUnenroll = makeWebAuthnAssertion({ credentialId: ecCredId, privateKey: ecPair.privateKey, alg: -7, challenge: unenrollChallenge2, origin, rpId });
  const unenrollOk = await fetch(`${base}/api/drop/webauthn/unenroll/verify`, { method: 'POST', headers: iphoneHttps, body: JSON.stringify({ assertion: goodUnenroll }) });
  assert.equal(unenrollOk.status, 200);
  assert.equal((await unenrollOk.json()).enrolled, false);

  // After unenroll, iPhone can reveal secB without WebAuthn
  const revAfterUnenroll = await fetch(`${base}/api/drop/${secB.id}/reveal`, { method: 'POST', headers: iphoneHttps, body: '{}' });
  assert.equal(revAfterUnenroll.status, 200);
  assert.equal((await revAfterUnenroll.json()).text, 'secret-B-es256');
});

test('unlocking a PC takes a Face ID check made for that PC', async (t) => {
  const pc = { locked: true };
  const agent = http.createServer((req, res) => { req.resume(); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(req.url === '/api/lock' ? { ...pc, held: false } : {})); }).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.close(); agent.closeAllConnections(); });
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const agentUrl = `http://127.0.0.1:${agent.address().port}`;
  const remote = { url: 'https://pc.ts.net:7443', unlock: true };
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [
      { id: 'mac', type: 'local-mac', name: 'Mac', tailscaleIp: '100.64.0.1' },
      { id: 'pc', type: 'remote-win', name: 'PC', agentUrl, remote },
      { id: 'pc2', type: 'remote-win', name: 'PC 2', agentUrl, remote },
      { id: 'off', type: 'remote-win', name: 'PC 3', agentUrl },
    ],
    drop: { devices: [{ id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.2' }] },
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const rpId = 'mac.your-tailnet.ts.net';
  const origin = `https://${rpId}`;
  const headers = { 'Content-Type': 'application/json', 'X-Fleet-Action': '1', 'X-Forwarded-For': '100.64.0.2', 'X-Forwarded-Host': rpId, 'X-Forwarded-Proto': 'https', Origin: origin };
  const post = async (url, body = {}, h = headers) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: h, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const lock = async () => (await fetch(`http://127.0.0.1:${port}/api/machines/pc/lock`, { headers })).json();
  assert.deepEqual(await lock(), { locked: true, held: false, enrolled: false });
  assert.equal((await post('/api/machines/pc/unlock/options')).status, 403, 'not set up on this phone');
  assert.equal((await post('/api/machines/pc/unlock', {}, { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' })).status, 403, 'the Mac gets no ticket');

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const idBuf = crypto.randomBytes(32);
  const credentialId = idBuf.toString('base64url');
  const { options } = (await post('/api/drop/webauthn/register/options')).data;
  assert.equal((await post('/api/drop/webauthn/register/verify', { credential: {
    id: credentialId,
    clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin })).toString('base64url'),
    authenticatorData: makeWebAuthnAuthenticatorData({ rpId, flags: 0x45, signCount: 0, credentialIdBuf: idBuf }).toString('base64url'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    publicKeyAlgorithm: -7,
  } })).status, 200);
  assert.equal((await lock()).enrolled, true);

  const sign = async (url, extra) => {
    const { challenge } = (await post(url)).data.options;
    return makeWebAuthnAssertion({ credentialId, privateKey, alg: -7, challenge, origin, rpId, ...extra });
  };
  assert.equal((await post('/api/machines/pc/unlock')).status, 403, 'no check');
  assert.equal((await post('/api/machines/pc/unlock', { assertion: await sign('/api/machines/pc/unlock/options', { flags: 0x01 }) })).status, 403, 'present but not verified');
  assert.equal((await post('/api/machines/pc/unlock', { assertion: await sign('/api/machines/pc2/unlock/options') })).status, 403, 'made for another PC');
  assert.equal((await post('/api/machines/pc/unlock', { assertion: await sign('/api/drop/webauthn/unenroll/options') })).status, 403, 'made for something else');
  assert.equal((await post('/api/machines/off/unlock/options')).status, 404);
  assert.equal((await post('/api/machines/pc/hold', {}, { 'Content-Type': 'application/json' })).status, 403, 'needs the action header');

  const assertion = await sign('/api/machines/pc/unlock/options');
  const good = await post('/api/machines/pc/unlock', { assertion });
  assert.equal(good.status, 200);
  assert.deepEqual(Object.keys(good.data).sort(), ['ok', 'ticket'], 'Fleet itself never gets the PIN');
  assert.equal((await post('/api/machines/pc/unlock', { assertion })).status, 403, 'only once');
  pc.locked = false;
  assert.equal((await post('/api/machines/pc/unlock', { assertion: await sign('/api/machines/pc/unlock/options') })).status, 409);
});

test('Drop WebAuthn lets a device enroll again only after the Hub is renamed in Tailscale', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const statusPath = path.join(dir, 'tailscale.json');
  const dropDir = path.join(dir, 'drop');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'mac', type: 'local-mac', name: 'MacBook Air', tailscaleIp: '100.64.0.11' }],
    drop: { devices: [{ id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.12' }] },
  }));
  const setHubName = (name) => fs.writeFileSync(statusPath, JSON.stringify({
    Self: { HostName: 'MacBook Air', DNSName: `${name}.`, TailscaleIPs: ['100.64.0.11'], OS: 'macOS' },
  }));
  const oldHost = 'old-hub.tailnet.ts.net';
  const newHost = 'new-hub.tailnet.ts.net';
  setHubName(oldHost);

  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: dropDir,
      FLEET_PORT: String(port), FLEET_TAILSCALE_STATUS_FILE: statusPath,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const post = (host, urlPath, body = {}) => fetch(`${base}${urlPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'X-Fleet-Action': '1', 'X-Forwarded-For': '100.64.0.12',
      'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https', Origin: `https://${host}`,
    },
    body: JSON.stringify(body),
  });
  const status = async (host) => (await fetch(`${base}/api/drop`, {
    headers: { 'X-Forwarded-For': '100.64.0.12', 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https' },
  })).json().then((d) => d.webauthn);
  const enroll = async (host) => {
    const optRes = await post(host, '/api/drop/webauthn/register/options');
    if (optRes.status !== 200) return optRes.status;
    const { challenge } = (await optRes.json()).options;
    const idBuf = crypto.randomBytes(32);
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return (await post(host, '/api/drop/webauthn/register/verify', {
      credential: {
        id: idBuf.toString('base64url'),
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: `https://${host}` })).toString('base64url'),
        authenticatorData: makeWebAuthnAuthenticatorData({ rpId: host, flags: 0x45, credentialIdBuf: idBuf }).toString('base64url'),
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        publicKeyAlgorithm: -7,
      },
    })).status;
  };

  assert.equal(await enroll(oldHost), 200);

  // A made-up forwarded host is not a rename and cannot replace the credential
  assert.equal(await enroll(newHost), 409);
  assert.deepEqual(await status(newHost), { enrolled: true, eligible: true, renamed: false });

  setHubName(newHost);
  assert.deepEqual(await status(newHost), { enrolled: false, eligible: true, renamed: true });

  // Secrets stay locked until the device has enrolled again
  const sent = await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ text: 'locked', target: 'iphone', secret: true }),
  });
  assert.equal(sent.status, 201);
  const secretId = (await sent.json()).item.id;
  assert.equal((await post(newHost, `/api/drop/${secretId}/reveal`)).status, 403);

  assert.equal(await enroll(newHost), 200);
  assert.deepEqual(await status(newHost), { enrolled: true, eligible: true, renamed: false });
  const stored = JSON.parse(fs.readFileSync(path.join(dropDir, 'webauthn.json'), 'utf8')).credentials;
  assert.deepEqual(stored.map((c) => c.rpId), [newHost]);
  assert.equal(await enroll(newHost), 409);
});

test('service schema enforces guardrails, port uniqueness, and safe URLs', () => {
  const machines = [{ id: 'mac', type: 'local-mac' }, { id: 'pc', type: 'remote-win' }];

  const valid = validateServiceConfig({
    id: 'notes-app',
    name: 'Notes App',
    machineId: 'mac',
    icon: 'sparkles',
    url: 'https://mac.your-tailnet.ts.net:8443',
    port: 8101,
    probes: [
      {
        type: 'http',
        url: 'http://127.0.0.1:8101/api/health',
        extract: [{ path: 'mode', label: 'Mode' }],
      },
      { type: 'file', path: '/tmp/notes.db', label: 'Database', showSize: true },
    ],
    control: { type: 'launchd', label: 'com.example.notes', allowRestart: true },
  }, { machineIds: new Set(['mac', 'pc']) });

  assert.equal(valid.id, 'notes-app');
  assert.equal(valid.control.confirmStop, true);
  assert.equal(valid.probes.length, 2);

  // Rejects raw shell fields, unsafe URLs, unknown fields, and bad IDs
  for (const bad of [
    { id: 'Bad ID', name: 'X', machineId: 'mac', probe: { type: 'tcp', port: 8000 } },
    { id: 'x', name: 'X', machineId: 'nope', probe: { type: 'tcp', port: 8000 } },
    { id: 'x', name: 'X', machineId: 'mac', url: 'file:///etc/passwd', probe: { type: 'tcp', port: 8000 } },
    { id: 'x', name: 'X', machineId: 'mac', url: 'https://user:pass@example.com', probe: { type: 'tcp', port: 8000 } },
    { id: 'x', name: 'X', machineId: 'mac', startCmd: 'rm -rf /', probe: { type: 'tcp', port: 8000 } },
    { id: 'x', name: 'X', machineId: 'mac', control: { type: 'launchd', label: 'com.a', command: 'echo hi' }, probe: { type: 'tcp', port: 8000 } },
    { id: 'x', name: 'X', machineId: 'mac', probe: { type: 'http', url: 'http://127.0.0.1:8000/h', extract: [{ path: '__proto__.polluted', label: 'Bad' }] } },
    { id: 'x', name: 'X', machineId: 'mac', probe: { type: 'file', path: 'relative/path.db' } },
    { id: 'x', name: 'X', machineId: 'mac', unknownKey: 123, probe: { type: 'tcp', port: 8000 } },
  ]) {
    assert.throws(() => validateServiceConfig(bad, { machineIds: new Set(['mac', 'pc']) }), undefined, JSON.stringify(bad));
  }

  // Rejects port collisions on the same machine, allows same port on different machines
  assert.throws(() => validateServicesConfig([
    { id: 'svc-a', name: 'A', machineId: 'mac', port: 8100, probe: { type: 'tcp', port: 8100 } },
    { id: 'svc-b', name: 'B', machineId: 'mac', port: 8100, probe: { type: 'tcp', port: 8100 } },
  ], { machines }), /Port collision/);

  const multiHost = validateServicesConfig([
    { id: 'svc-a', name: 'A', machineId: 'mac', port: 8100, probe: { type: 'tcp', port: 8100 } },
    { id: 'svc-b', name: 'B', machineId: 'pc', port: 8100, probe: { type: 'tcp', port: 8100 } },
  ], { machines });
  assert.equal(multiHost.services.length, 2);

  // Output sanitizer strips bad URLs and unknown row kinds
  const sanitized = sanitizeServiceOutput({
    id: 'x',
    name: 'X',
    machineId: 'mac',
    url: 'javascript:alert(1)',
    sections: [
      {
        id: 's1',
        title: 'Details',
        rows: [
          { kind: 'kv', label: 'Version', value: '1.2.3' },
          { kind: 'raw_html', label: 'Evil', value: '<script>' },
          { kind: 'action', label: 'Bad link', buttonLabel: 'Open', url: 'file:///etc/hosts' },
        ],
      },
    ],
  });
  assert.equal(sanitized.url, null);
  assert.equal(sanitized.sections[0].rows.length, 1);
  assert.equal(sanitized.sections[0].rows[0].label, 'Version');
});

test('declarative service probes compute running, degraded, extracted details, and safe controls', async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'app.db');
  fs.writeFileSync(dbPath, 'sqlite-bytes-here');

  let healthStatus = 200;
  let healthBody = { ok: true, mode: 'live', queue: { active: 2 } };
  const srv = http.createServer((req, res) => {
    res.writeHead(healthStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(healthBody));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const port = srv.address().port;

  const spec = validateServiceConfig({
    id: 'demo-svc',
    name: 'Demo Service',
    machineId: 'mac',
    url: `http://127.0.0.1:${port}`,
    port,
    probes: [
      {
        type: 'http',
        label: 'API health',
        url: `http://127.0.0.1:${port}/health`,
        extract: [
          { path: 'mode', label: 'Mode', section: 'Runtime' },
          { path: 'queue.active', label: 'Active jobs', section: 'Runtime' },
        ],
      },
      { type: 'process', name: 'demo-daemon', label: 'Process' },
      { type: 'file', path: dbPath, label: 'Database', showSize: true, showMtime: true },
    ],
    control: { type: 'launchd', label: 'com.example.demo', allowRestart: true },
  }, { machineIds: new Set(['mac']) });

  // All checks pass -> Running + extracted sections + Stop/Restart actions
  const runningOut = await evaluateDeclarativeService(spec, {
    machine: { id: 'mac', name: 'Studio Mac', kind: 'mac', online: true, processes: [{ name: 'demo-daemon', pct: 0.4 }] },
  });
  assert.equal(runningOut.running, true);
  assert.equal(runningOut.degraded, false);
  assert.equal(runningOut.statusText, 'Running');
  assert.equal(runningOut.startAction, null);
  assert.equal(runningOut.stopAction.action, 'service:demo-svc:stop');
  assert.equal(runningOut.stopAction.confirm, true);
  assert.equal(runningOut.actions[0].action, 'service:demo-svc:restart');
  const runtimeSec = runningOut.sections.find((s) => s.title === 'Runtime');
  assert.ok(runtimeSec);
  assert.deepEqual(runtimeSec.rows.map((r) => [r.label, r.value]), [['Mode', 'live'], ['Active jobs', '2']]);
  const detailsSec = runningOut.sections.find((s) => s.title === 'Details');
  assert.ok(detailsSec.rows.some((r) => r.label === 'Database size'));

  // HTTP fails while process & file still exist -> Degraded
  healthStatus = 503;
  const degradedOut = await evaluateDeclarativeService(spec, {
    machine: { id: 'mac', name: 'Studio Mac', kind: 'mac', online: true, processes: [{ name: 'demo-daemon', pct: 0.1 }] },
  });
  assert.equal(degradedOut.running, false);
  assert.equal(degradedOut.degraded, true);
  assert.equal(degradedOut.statusText, 'Degraded');
  assert.equal(degradedOut.startAction.action, 'service:demo-svc:start');
  assert.equal(degradedOut.stopAction.action, 'service:demo-svc:stop');

  // Whitelisted control runner calls launchctl with fixed argument array (no shell)
  const calls = [];
  const ctrlRes = await runControl(spec.control, 'restart', {
    run: async (cmd, args) => {
      calls.push([cmd, args]);
      return { ok: true, stdout: '', stderr: '' };
    },
  });
  assert.equal(ctrlRes.ok, true);
  assert.equal(calls[0][0], 'launchctl');
  assert.equal(calls[0][1][0], 'kickstart');
  assert.equal(calls[0][1][1], '-k');
});

test('auto-shutdown respects generic blocksAutoShutdown services', () => {
  const t0 = 1_700_000_000_000;
  const idleRule = validateAutoShutdownInput({ mode: 'idle', minutes: 30 }, t0);
  const idlePc = { id: 'pc', online: true, sys: { locked: true, cpuPct: 2 }, gpu: { utilPct: 1, encPct: 0 }, lumex: { browserReady: false } };

  const blocked = evaluateAutoShutdown(idleRule, idlePc, t0, [
    { id: 'render-worker', machineId: 'pc', name: 'Blender Render', blocksAutoShutdown: true, active: true, activeReason: 'Rendering' },
  ]);
  assert.equal(blocked.view.pausedReason, 'Rendering');
  assert.equal(blocked.shouldShutdown, false);
});

test('Hub serves declarative services + Lumex sections and validates via scripts/validate-service.mjs', async (t) => {
  const dir = tempDir(t);
  const svcServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '2.4.0' }));
  });
  await new Promise((resolve) => svcServer.listen(0, '127.0.0.1', resolve));
  t.after(() => svcServer.close());
  const svcPort = svcServer.address().port;

  const agent = http.createServer((req, res) => {
    res.end(JSON.stringify({
      agentVersion: 3,
      mode: 'Normal',
      sys: { cpuPct: 4, topProcs: [], processes: [] },
      lumex: { appRunning: true, caddyRunning: true, gatewayRunning: true, browserListening: true, browserReady: true },
    }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [
      { id: 'mac', type: 'local-mac', name: 'Test Mac' },
      { id: 'pc', type: 'remote-win', name: 'Test PC', agentUrl: `http://127.0.0.1:${agent.address().port}`, lumexUrl: 'https://lumex.example.com' },
    ],
    services: [
      {
        id: 'sample-api',
        name: 'Sample API',
        machineId: 'mac',
        icon: 'globe',
        url: `http://127.0.0.1:${svcPort}`,
        port: svcPort,
        probes: [
          {
            type: 'http',
            label: 'Health endpoint',
            url: `http://127.0.0.1:${svcPort}/health`,
            extract: [{ path: 'version', label: 'Version', section: 'Info' }],
          },
        ],
      },
    ],
  }));

  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: prefsPath, FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const data = await (await fetch(`http://127.0.0.1:${port}/api/fleet?fresh=1`)).json();
  const lumex = data.fleetServices.find((s) => s.id === 'pc:lumex-browser');
  const sample = data.fleetServices.find((s) => s.id === 'sample-api');

  assert.ok(lumex);
  assert.equal(lumex.running, true);
  assert.ok(lumex.sections.some((s) => s.title === 'Runs on'));
  assert.ok(Array.isArray(lumex.facts));

  assert.ok(sample);
  assert.equal(sample.running, true);
  assert.equal(sample.stopAction, null); // read-only by default
  assert.equal(sample.sections.find((s) => s.title === 'Info')?.rows[0]?.value, '2.4.0');

  // Read-only service rejects control action cleanly with 400
  const roRes = await fetch(`http://127.0.0.1:${port}/api/services/sample-api/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ action: 'stop' }),
  });
  assert.equal(roRes.status, 400);

  // Guardrail CLI validates both the test config and TEMPLATE.service.json
  const validateScript = fileURLToPath(new URL('../scripts/validate-service.mjs', import.meta.url));
  const templatePath = fileURLToPath(new URL('../services/TEMPLATE.service.json', import.meta.url));
  const runCli = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [validateScript, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });

  const cli1 = await runCli(['--config', configPath, '--probe']);
  assert.equal(cli1.code, 0, cli1.out);
  assert.match(cli1.out, /sample-api/);

  const cli2 = await runCli(['--config', configPath, '--file', templatePath]);
  assert.equal(cli2.code, 0, cli2.out);
});

test('app shortcuts: bundle names, Mac app scan and live state', async (t) => {
  assert.equal(bundleOf('/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari'), 'Safari.app');
  assert.equal(bundleOf('/usr/sbin/cfprefsd'), null);

  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'Zed.app/Contents'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'Suite/Alpha.app'), { recursive: true });
  assert.deepEqual((await listMacApps([dir, path.join(dir, 'missing')])).map((a) => [a.name, a.process]), [['Alpha', 'Alpha.app'], ['Zed', 'Zed.app']]);

  const saved = [{ id: '/x', name: 'Steam', process: 'steam' }];
  const running = (live) => resolveApps(saved, live)[0].running;
  assert.equal(running({ online: true, processes: [{ name: 'Steam.exe', pct: 0 }] }), true);
  assert.equal(running({ online: true, processes: [{ name: 'other', pct: 0 }] }), false);
  assert.equal(running({ online: true, processes: null }), null);
  assert.equal(running({ online: false, processes: [] }), null);
});

test('app shortcuts: reads an installed Mac app\'s icon by name', { skip: process.platform !== 'darwin' }, async () => {
  const apps = [{ id: '/System/Applications/Calculator.app', name: 'Calculator', process: 'Calculator.app' }];
  const png = await macAppIcon('calculator', apps);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.ok(png.length > 2000, 'the icon is not blank');
  assert.equal(await macAppIcon('Steam', apps), null);
});

test('app shortcuts: Tailscale on Windows counts as running from its service, without the tray app', () => {
  const saved = [{ id: 'ts', name: 'Tailscale', process: 'tailscale-ipn' }];
  const running = (...names) => resolveApps(saved, { online: true, processes: names.map((name) => ({ name, pct: 0 })) })[0].running;
  assert.equal(running('tailscaled'), true);
  assert.equal(running('tailscale-ipn'), true);
  assert.equal(running('rex-net-tailscale'), false);
});

test('app shortcuts: opens and quits a real, windowless Mac app', { skip: process.platform !== 'darwin' }, async (t) => {
  const bundle = path.join(tempDir(t), 'FleetTestApp.app');
  fs.mkdirSync(path.join(bundle, 'Contents/MacOS'), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>FleetTestApp</string><key>CFBundleIdentifier</key><string>test.fleet.app</string>
    <key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`);
  const source = path.join(bundle, 'main.swift');
  fs.writeFileSync(source, 'import AppKit\nNSApplication.shared.run()\n');
  const build = spawn('swiftc', [source, '-o', path.join(bundle, 'Contents/MacOS/FleetTestApp')], { stdio: 'ignore' });
  const [code] = await once(build, 'exit').catch(() => [1]);
  if (code !== 0) return t.skip('swiftc is not available');
  // macOS remembers every app it has opened, by its real path, even after the bundle is deleted.
  const registered = fs.realpathSync(bundle);
  t.after(() => spawnSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-u', registered]));

  const app = { id: bundle, name: 'FleetTestApp', process: 'FleetTestApp.app' };
  const isRunning = async () => (await collectMacStatus({ id: 'mac' })).runningApps.includes(app.process);
  assert.equal((await closeMacApp(app)).message, "FleetTestApp isn't running.");
  await openMacApp(app);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await isRunning(), true);
  assert.equal((await closeMacApp(app)).message, 'Closed FleetTestApp.');
  assert.equal(await isRunning(), false);
});

test('Hub API only opens and closes apps that were added from the PC\'s own list', async (t) => {
  const dir = tempDir(t);
  const steam = { id: 'C:\\Menu\\Steam.lnk', name: 'Steam', process: 'steam' };
  const received = [];
  let hasApps = true;
  const agent = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url.startsWith('/api/status')) {
      return res.end(JSON.stringify({ agentVersion: 4, mode: 'Normal', sys: { cpuPct: 3, topProcs: [], processes: [{ name: 'steam', pct: 0 }] } }));
    }
    if (req.url === '/api/apps' && hasApps) {
      if (req.method === 'GET') return res.end(JSON.stringify({ apps: [steam] }));
      received.push(JSON.parse(raw));
      return res.end(JSON.stringify({ ok: true, message: 'Done.' }));
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());
  const configPath = path.join(dir, 'config.json');
  const prefsPath = path.join(dir, 'prefs.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'pc', type: 'remote-win', name: 'PC', agentUrl: `http://127.0.0.1:${agent.address().port}` }],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: prefsPath, FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const act = (action, app, headers = { 'X-Fleet-Action': '1' }) =>
    fetch(`${base}/api/machines/pc/action`, { method: 'POST', headers, body: JSON.stringify({ action, app }) });
  const apps = async () => (await (await fetch(`${base}/api/fleet?fresh=1`)).json()).machines[0].apps;

  assert.deepEqual(await (await fetch(`${base}/api/machines/pc/apps`)).json(), { apps: [{ id: steam.id, name: 'Steam' }] });
  assert.equal((await act('app-add', steam.id, {})).status, 403);
  assert.equal((await act('app-add', 'C:\\evil.exe')).status, 404);
  assert.equal((await act('app-open', steam.id)).status, 404); // installed, but not added
  assert.deepEqual(received, []);

  assert.equal((await act('app-add', steam.id)).status, 200);
  assert.equal((await fetch(`${base}/api/app-icon?name=${encodeURIComponent('../../etc/passwd')}`)).status, 404);
  assert.deepEqual(await apps(), [{ id: steam.id, name: 'Steam', running: true }]);
  assert.deepEqual(createPrefsStore(prefsPath, ['pc']).get().apps, { pc: [steam] });
  assert.equal((await act('app-open', steam.id)).status, 200);
  assert.equal((await act('app-close', steam.id)).status, 200);
  assert.deepEqual(received, [{ action: 'open', id: steam.id }, { action: 'close', id: steam.id }]);

  assert.equal((await act('app-remove', steam.id)).status, 200);
  assert.deepEqual(await apps(), []);

  hasApps = false; // agent older than v4
  const old = await fetch(`${base}/api/machines/pc/apps`);
  assert.equal(old.status, 502);
  assert.match((await old.json()).error, /Update the agent/);
});

/* ---------- Terminals ---------- */
const REX_ID = 'session:01a2b40d-33e4-7249-b439-83fe27fc9b94';

test('terminals: only real session IDs become links, and server addresses can\'t be options', () => {
  assert.equal(sessionLink(REX_ID), `rex://session/${REX_ID}`);
  for (const bad of ['', null, 'session:x', `${REX_ID}"><script>`, `${REX_ID}\n`]) assert.equal(sessionLink(bad), null);
  assert.deepEqual(rexServerArgs(true), []);
  assert.deepEqual(rexServerArgs('pc-rex.example.ts.net'), ['-S', 'https://pc-rex.example.ts.net']);
  assert.deepEqual(rexServerArgs('ssh://me@pc'), ['-S', 'ssh://me@pc']);
  for (const bad of [undefined, false, '', '--help', 'pc; rm -rf', 'file:///x']) assert.equal(rexServerArgs(bad), null);
  assert.deepEqual(parseSessions(JSON.stringify({ sessions: [{ session_id: REX_ID, label: 'work' }, { session_id: 'nope', label: 'x' }] })),
    [{ id: REX_ID, label: 'work', url: `rex://session/${REX_ID}` }]);
  assert.deepEqual(parseSessions('{"sessions":null}'), []);
});

test('terminals: Rex sessions can still be listed when rex is set, without being required', async () => {
  const calls = [];
  let sessions = [];
  const terminals = createTerminals({
    spawnShell: () => ({ write() {}, resize() {}, kill() {} }),
    fetchAgent: async (_url, { body } = {}) => {
      if (body?.action === 'start') return { ok: true, status: 200, data: { ok: true, home: 'C:\\\\Users\\\\me', columns: 80, rows: 24 } };
      if (body?.action === 'stop') return { ok: true, status: 200, data: { ok: true } };
      return { ok: true, status: 200, data: { running: true, seq: 0, data: '', columns: 80, rows: 24 } };
    },
    runRex: async (args) => {
      calls.push(args.join(' '));
      if (args.includes('new')) sessions = [{ session_id: REX_ID, label: 'fleet' }];
      return JSON.stringify(args.includes('new') ? sessions[0] : { sessions });
    },
  });
  const pc = { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: 'http://127.0.0.1:9', rex: 'pc-rex.example.ts.net' };
  const url = `rex://session/${REX_ID}`;
  assert.deepEqual(await terminals.view(pc, { online: true }), { ready: true, running: false, sessions: [] });
  assert.equal(await terminals.open(pc), url);
  assert.equal(await terminals.open(pc), url);
  assert.equal(calls.filter((c) => c.includes('new')).length, 1);
  assert.deepEqual(await terminals.view(pc, { online: true }), { ready: true, running: true, sessions: [{ label: 'fleet', url, fleet: true }] });
  assert.deepEqual(await terminals.view(pc, { online: false }), { ready: false, running: false, sessions: [] });
  assert.equal(await terminals.view({ id: 'x' }, { online: true }), undefined);
  await assert.rejects(terminals.open({ id: 'x' }), /not set up/);
  terminals.close();

  const down = createTerminals({
    spawnShell: () => ({ write() {}, resize() {}, kill() {} }),
    fetchAgent: async (_url, { body } = {}) => body?.action === 'start'
      ? { ok: true, status: 200, data: { ok: true, columns: 80, rows: 24 } }
      : { ok: true, status: 200, data: { running: true, seq: 0, data: '' } },
    runRex: async () => { throw new Error('exit 4'); },
  });
  assert.deepEqual(await down.view(pc, { online: true }), { ready: true, running: false, sessions: [] });
  assert.equal(await down.open(pc), null); // shell still starts when Rex is down
  down.close();
});

test('Hub API starts a shell terminal and guards it', async (t) => {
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
  const open = (headers) => fetch(`${base}/api/machines/mac/action`, { method: 'POST', headers, body: JSON.stringify({ action: 'terminal-open', command: 'id', label: 'x' }) });
  assert.equal((await open({})).status, 403);
  assert.equal((await open({ 'X-Fleet-Action': '1', Origin: 'https://evil.example' })).status, 403);
  assert.equal((await (await fetch(`${base}/api/fleet`)).json()).machines[0].terminal, undefined);
  // Terminals inside Fleet are off unless config.json turns them on.
  assert.deepEqual(await (await fetch(`${base}/api/terminal`)).json(), { allowed: false });
  assert.equal((await fetch(`${base}/api/machines/mac/terminal`)).status, 403);
  assert.equal((await fetch(`${base}/api/machines/mac/terminal`, { method: 'POST', headers: { 'X-Fleet-Action': '1' }, body: '{"parts":[{"text":"id"}]}' })).status, 403);
  assert.equal((await open({ 'X-Fleet-Action': '1' })).status, 403);
});

test('updates: only listed apps, one at a time, for devices that may use the terminal, and a new Hub still knows', async (t) => {
  const dir = tempDir(t);
  const command = path.join(dir, 'update-app');
  const go = path.join(dir, 'go');
  const link = 't3code://new?repo=owner%2Fapp&prompt=Combine%20them';
  const app = (id, targets, extra = { repo: 'owner/app; x' }) => ({ id, name: id, targets: targets.map((target) => ({ id: target, name: target, needs: ['pc'] })), ...extra });
  const list = JSON.stringify([app('fleet', ['air'], { check: true, repo: 'owner/fleet', checkout: '~/code/fleet' }), app('lumex', ['air', 'pc']), app('Bad;id', ['pc']), app('empty', [])]);
  fs.writeFileSync(command, `#!/bin/bash
if [ "$1" = --list ]; then echo '${list}'; exit; fi
echo "$*" >> '${dir}/calls'
if [ "$2" = --check ]; then echo '{"ok":false,"summary":"x","error":"Same lines","link":"${link}"}' > "$4"; exit 1; fi
echo "args: $*"
for _ in $(seq 200); do [ -f '${go}' ] && break; sleep 0.05; done
if [ "$3" = pc ]; then printf 'a.swift:1:2: error: broken\nlast line\n'; exit 1; fi
echo '{"ok":true,"summary":"Updated","link":"t3code://pair?pairingUrl=x"}' > "$5"
`, { mode: 0o755 });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }], terminal: { devices: ['100.64.0.2'] } }));
  const boot = async () => {
    const port = await freePort();
    const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
      env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_UPDATE_APP: command, FLEET_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => hub.kill());
    await once(hub.stdout, 'data');
    return { hub, ask: async (route = '', headers = {}, method = route ? 'POST' : 'GET') => {
      const res = await fetch(`http://127.0.0.1:${port}/api/updates${route}`, { method, headers });
      return { status: res.status, body: await res.json() };
    } };
  };
  let { hub, ask } = await boot();
  const ok = { 'X-Fleet-Action': '1' };
  const stranger = { 'X-Forwarded-For': '100.64.0.9' };
  const phone = { 'X-Forwarded-For': '100.64.0.2' };
  assert.deepEqual((await ask('', stranger)).body, { allowed: false });
  for (const headers of [{}, { ...ok, ...stranger }, { ...ok, Origin: 'https://evil.example' }]) {
    assert.equal((await ask('/lumex/air', headers)).status, 403);
    assert.equal((await ask('/fleet/check', headers)).status, 403);
  }
  const first = (await ask('', phone)).body;
  assert.deepEqual(first.apps.map((a) => [a.id, a.check, a.targets.map((x) => x.id)]), [['fleet', true, ['air']], ['lumex', false, ['air', 'pc']]]);
  assert.match(decodeURIComponent(first.apps[0].commitUrl), /^t3code:\/\/new\?repo=owner\/fleet&prompt=Commit .*~\/code\/fleet/);
  assert.equal(first.apps[1].commitUrl, null); // not a repository
  assert.deepEqual(first.setup, {}); // no `t3` in config.json
  assert.deepEqual(first.jobs, []);
  assert.equal((await ask('/other/pc', ok)).status, 404);
  assert.equal((await ask('/fleet/pc', ok)).status, 404);
  assert.equal((await ask('/lumex/check', ok)).status, 404);
  assert.equal(fs.existsSync(path.join(dir, 'calls')), false);
  assert.deepEqual((await ask('/fleet/check', { ...ok, ...phone })).body, { ok: false, summary: 'x', error: 'Same lines', link });

  assert.equal((await ask('/fleet/air', { ...ok, ...phone })).status, 200);
  assert.equal((await ask('/lumex/air', ok)).status, 409);
  assert.equal((await ask()).body.jobs[0].running, true);
  // The update goes on while the Hub is replaced.
  hub.kill();
  ({ hub, ask } = await boot());
  assert.equal((await ask()).body.jobs[0].running, true);
  const finished = async (target) => {
    for (let i = 0; i < 100; i++) {
      const job = (await ask()).body.jobs.find((j) => j.target === target);
      if (job && !job.running) return job;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  };
  fs.writeFileSync(go, '');
  const done = await finished('air');
  assert.deepEqual([done.app, done.ok, done.summary, done.link], ['fleet', true, 'Updated', null]); // not a draft link
  // It stopped without saying how it went.
  assert.equal((await ask('/lumex/pc', ok)).status, 200);
  const failed = await finished('pc');
  assert.deepEqual([failed.ok, failed.error], [false, 'a.swift:1:2: error: broken']);
  assert.match(failed.log, /^args: lumex --on pc --result .*lumex\.pc\.result\.json\n/);
});

test('updates: an app that can updates its machines at the same time, from a version on its list', async (t) => {
  const dir = tempDir(t);
  const command = path.join(dir, 'update-app');
  const target = (id) => ({ id, name: id, needs: [], steps: { 'Patching': 'Building', 'Launching': 'Restarting' } });
  const list = JSON.stringify([
    { id: 'lumex', sources: true, parallel: true, targets: [target('air'), target('pc')] },
    { id: 'fleet', targets: [target('air'), target('pc')] },
  ]);
  const sources = JSON.stringify([
    { id: 'pc', name: 'main', where: 'pc', dirty: 2, ahead: -1, targets: ['air', 'pc'], path: 'C:/secret' },
    { id: 'wt-1', name: 'fix/player', where: 'pc', ahead: 5, committedAt: '2026-01-02T03:04:05+01:00', targets: ['air', 'pc'] },
    { id: 'github', name: 'main', where: 'github', targets: ['air'] },
    { id: '../x', name: 'bad' },
  ]);
  fs.writeFileSync(command, `#!/bin/bash
if [ "$1" = --list ]; then echo '${list}'; exit; fi
if [ "$2" = --sources ]; then echo '${sources}'; exit; fi
echo "$*" >> '${dir}/calls'
echo 'npm notice run Patching /private/tmp/lumex-patch.a1/app'
for _ in $(seq 200); do [ -f '${dir}/go' ] && break; sleep 0.05; done
[ "$7" = github ] && exit 1
echo '{"ok":true,"summary":"Updated","version":{"id":"'"$7"'","name":"fix/player","dirty":1}}' > "$5"
`, { mode: 0o755 });
  const updates = createUpdates({ command, dir: path.join(dir, 'updates') });
  const job = async (id) => (await updates.status()).jobs.find((j) => j.target === id);
  const until = async (check) => { for (let i = 0; i < 100 && !await check(); i++) await new Promise((resolve) => setTimeout(resolve, 50)); };

  assert.equal(await updates.sources('fleet'), null);
  assert.deepEqual((await updates.sources('lumex')).map((s) => [s.id, s.dirty, s.ahead, s.path]), [['pc', 2, 0, undefined], ['wt-1', 0, 5, undefined], ['github', 0, 0, undefined]]);
  for (const [target, source] of [['air', 'wt-2'], ['pc', 'github'], ['air', '--from'], ['air', 7]]) assert.equal((await updates.start('lumex', target, source)).status, 400);
  assert.equal((await updates.start('fleet', 'air', 'pc')).status, 400);
  assert.equal(fs.existsSync(path.join(dir, 'calls')), false);

  // Both machines, but the second press on one of them and any other app have to wait.
  assert.deepEqual((await Promise.all([updates.start('lumex', 'air', 'wt-1'), updates.start('lumex', 'pc', 'wt-1'), updates.start('lumex', 'pc', 'wt-1')])).map((r) => r.status), [200, 200, 409]);
  assert.equal((await updates.start('fleet', 'air')).status, 409);
  await until(async () => (await job('air')).step);
  const running = await job('air');
  assert.deepEqual([running.running, running.step, running.line, running.elapsedMs >= 0], [true, 'Building', 'Patching app', true]);
  assert.match(fs.readFileSync(path.join(dir, 'calls'), 'utf8'), /^lumex --on air --result \S+ --from wt-1$/m);
  fs.writeFileSync(path.join(dir, 'go'), '');
  await until(async () => !(await job('air')).running && !(await job('pc')).running);
  assert.deepEqual((await job('pc')).version, { name: 'fix/player', github: false, dirty: 1 });

  // What is installed is still known after an update that failed.
  assert.equal((await updates.start('lumex', 'air', 'github')).status, 200);
  await until(async () => !(await job('air')).running);
  const failed = await job('air');
  assert.deepEqual([failed.ok, failed.step, failed.installed.version.name], [false, 'Building', 'fix/player']);

  // One that can't runs alone.
  fs.rmSync(path.join(dir, 'go'));
  assert.deepEqual((await Promise.all([updates.start('fleet', 'air'), updates.start('fleet', 'pc')])).map((r) => r.status), [200, 409]);
  fs.writeFileSync(path.join(dir, 'go'), '');
  await until(async () => !(await updates.status()).jobs.some((j) => j.running));
});

test('updates: the log as a step and one short line', () => {
  const steps = [['Building', 'Building'], ['Launching', 'Restarting']];
  assert.equal(currentStep('', steps), null);
  assert.equal(currentStep('Building\nLaunching\nx', steps), 'Restarting');
  assert.equal(shortLine('--validated:/private/tmp/lumex-patch.sJdNnG/app/release/Lumex.app'), '--validated:app/release/Lumex.app');
  assert.equal(shortLine('npm notice run tsc -p tsconfig.json'), 'tsc -p tsconfig.json');
  assert.deepEqual(cleanSources('x'), []);
  assert.deepEqual(cleanSources(['latest', 'pc', 'air', 'github', 'elsewhere'].map((where, i) => ({ id: `s${i}`, where }))).map((s) => s.where), ['latest', 'pc', 'air', 'github', 'pc']);
});

test('updates: status, trees, and noLaunch flags are cleaned and validated', async (t) => {
  const dir = tempDir(t);
  const command = path.join(dir, 'update-app');
  const h1 = 'a'.repeat(40);
  const h2 = 'b'.repeat(40);
  const list = JSON.stringify([
    { id: 'lumex', sources: true, status: true, noLaunch: true, targets: [{ id: 'air', name: 'Mac', needs: [] }, { id: 'pc', name: 'PC', needs: [] }] },
    { id: 'fleet', check: true, sources: true, targets: [{ id: 'air', name: 'Mac', needs: [] }] },
  ]);
  const status = JSON.stringify({
    sources: [
      { id: 'pc', name: 'main', where: 'pc', commit: '12345678', targets: ['air', 'pc'], installed: ['air', '../bad'] },
    ],
    installed: {
      air: { state: 'known', name: 'main', commit: '12345678', dirty: 1, at: '2026-01-02T03:04:05+01:00' },
      pc: { state: 'unknown' },
      bad: { state: 'bogus' },
    },
  });
  const check = JSON.stringify({ ok: true, summary: 'Up to date', current: true, installed: h1, trees: { latest: h1, pc: h2, '../bad': h1, air: 'short' } });
  fs.writeFileSync(command, `#!/bin/bash
if [ "$1" = --list ]; then echo '${list}'; exit; fi
if [ "$2" = --status ]; then echo '${status}'; exit; fi
if [ "$2" = --check ]; then echo '${check}' > "$4"; exit 0; fi
echo "$*" >> '${dir}/calls'
echo '{"ok":true,"summary":"Updated"}' > "$5"
`, { mode: 0o755 });
  const updates = createUpdates({ command, dir: path.join(dir, 'updates') });
  const until = async (fn) => { for (let i = 0; i < 100 && !await fn(); i++) await new Promise((resolve) => setTimeout(resolve, 25)); };

  const data = await updates.sourcesWithStatus('lumex');
  assert.deepEqual(data.sources.map((s) => [s.id, s.commit, s.installed]), [['pc', '12345678', ['air']]]);
  assert.deepEqual(data.installed, {
    air: { state: 'known', name: 'main', commit: '12345678', dirty: 1, at: '2026-01-02T03:04:05+01:00' },
    pc: { state: 'unknown' },
  });
  assert.deepEqual(cleanInstalled('x'), {});

  const checked = await updates.check('fleet');
  assert.deepEqual(checked, { ok: true, current: true, installed: h1, trees: { latest: h1, pc: h2 }, summary: 'Up to date', error: null, link: null });

  assert.equal((await updates.start('fleet', 'air', null, { noLaunch: true })).status, 400);
  assert.equal((await updates.start('lumex', 'pc', 'pc', { noLaunch: true, ifNeeded: true })).status, 200);
  await until(async () => !(await updates.status()).jobs.some((j) => j.running));
  assert.match(fs.readFileSync(path.join(dir, 'calls'), 'utf8'), /^lumex --on pc --result \S+ --from pc --no-launch --if-needed$/m);
});

test('updates: a service without a script links to a draft that makes one', () => {
  assert.equal(setupLink(null, { id: 'x', name: 'X' }), null);
  const cloud = setupLink('owner/root', { id: 'railway-golf', name: 'Golf & "tee" #1', machineId: 'cloud', machineName: 'Railway', url: 'https://golf.example/' });
  assert.match(cloud, /^t3code:\/\/new\?repo=[A-Za-z0-9.\-_%]+&prompt=[^&#\s]+$/); // what Fleet.app opens
  assert.match(decodeURIComponent(cloud), /Golf & "tee" #1 from Fleet\. It runs on Railway at https:\/\/golf\.example\/.*"updateApps": \{ "railway-golf"/s);
  assert.match(decodeURIComponent(setupLink('owner/root', { id: 'api', name: 'API', machineId: 'mac' })), /"updateApp": "<app>" on the service "api"/);
  assert.deepEqual(validateCloudConfig({ updateApps: { 'railway-golf': 'golf' } }).updateApps, { 'railway-golf': 'golf' });
  assert.throws(() => validateCloudConfig({ updateApps: { 'railway-golf': 'golf; id' } }), /updateApps/);
});

test('terminal: off without a config block, and only for this Mac and listed devices', () => {
  assert.equal(terminalAccess(undefined), null);
  assert.throws(() => terminalAccess({ devices: ['iphone'] }), /Tailscale addresses/);
  const access = terminalAccess({ devices: ['100.64.0.2', 'fd7a:115c:a1e0::2'] });
  const opts = { hosts: ['mac.x.ts.net'], own: ['127.0.0.1', '100.64.0.1'] };
  const ask = (remoteAddress, headers = {}, a = access) => terminalRefusal({ socket: { remoteAddress }, headers: { host: '127.0.0.1:8788', ...headers } }, a, opts);
  assert.match(ask('127.0.0.1', {}, null), /turned off/);
  assert.equal(ask('127.0.0.1'), null);
  assert.equal(ask('::ffff:127.0.0.1', { host: 'localhost:8788', 'sec-fetch-site': 'same-origin' }), null);
  assert.equal(ask('100.64.0.1', { host: '100.64.0.1:8788' }), null);
  assert.equal(ask('100.64.0.2', { host: '100.64.0.1:8788' }), null);
  assert.equal(ask('127.0.0.1', { host: 'mac.x.ts.net:8443', 'x-forwarded-for': '100.64.0.2' }), null);
  assert.equal(ask('127.0.0.1', { 'x-forwarded-for': 'fd7a:115c:a1e0::2' }), null);
  // Others, and anyone claiming to be someone else
  assert.match(ask('100.64.0.9'), /This device/);
  assert.match(ask('100.64.0.9', { 'x-forwarded-for': '100.64.0.2' }), /This device/);
  assert.match(ask('127.0.0.1', { 'x-forwarded-for': '100.64.0.2, 100.64.0.9' }), /This device/);
  assert.match(ask('127.0.0.1', { 'x-forwarded-for': '' }), /This device/);
  assert.match(ask('127.0.0.1', { 'tailscale-funnel-request': '?1' }), /internet/);
  // Other websites, also through a name that points here
  assert.match(ask('127.0.0.1', { host: 'evil.example:8788' }), /Wrong address/);
  for (const site of ['cross-site', 'same-site']) assert.match(ask('127.0.0.1', { 'sec-fetch-site': site }), /Cross-site/);
});

test('terminal: input is text, a paste or a known key', () => {
  const ok = [{ text: 'dir' }, { key: 'enter' }, { key: 'ctrl+c' }, { key: 'alt+shift+left' }, { paste: 'a\nb' }];
  assert.deepEqual(checkInput(ok), ok);
  for (const bad of [undefined, [], [null], [{}], [{ text: '' }], [{ text: 'a\x1b[A' }], [{ text: 'a', key: 'enter' }], [{ key: 'super+q' }], [{ method: 'x' }], [{ text: 'x'.repeat(100_001) }]]) {
    assert.throws(() => checkInput(bad));
  }
  assert.deepEqual(checkSize({ columns: 80, rows: 24, x: 1 }), { columns: 80, rows: 24 });
  for (const bad of [null, { columns: 1, rows: 24 }, { columns: 80.5, rows: 24 }, { columns: 80, rows: 9999 }]) assert.throws(() => checkSize(bad));
});

test('terminal: reads colors, styles and the cursor, and drops other escapes', () => {
  assert.deepEqual(parseScreen('\x1b[?1004hhi \x1b[0m\x1b[1;38;5;9mred\x1b[0m <b>\r\n\x1b[4;38;2;1;2;255mu\x1b[0m\x1b]8;;http://x\x07link\x1b[2;3H', 2), [
    [['hi ', null, null, 0], ['red', 9, null, BOLD], [' <b>', null, null, 0]],
    [['u', '#0102ff', null, UNDERLINE], ['l', null, null, 0], ['i', null, null, CURSOR], ['nk', null, null, 0]],
  ]);
  // Two rows of scrollback above a three-row screen; unused rows below the cursor are left out.
  assert.deepEqual(parseScreen('a\r\nb\r\n$ \r\n\r\n\x1b[1;3H', 3), [
    [['a', null, null, 0]], [['b', null, null, 0]], [['$ ', null, null, 0], [' ', null, null, CURSOR]]]);
  assert.deepEqual(parseScreen('日x\x1b[1;3H', 1), [[['日', null, null, 0], ['x', null, null, CURSOR]]]);
  assert.deepEqual(parseScreen('x\x1b[?25l\x1b[1;1H', 1), [[['x', null, null, 0]]]);
});

test('terminal: sends only the lines that changed', () => {
  assert.deepEqual(screenDelta(['a', 'b'], ['a', 'c', 'd']), { drop: 0, keep: 1, lines: ['c', 'd'] });
  assert.deepEqual(screenDelta(['a', 'b', 'c'], ['b', 'c', 'd'], 1), { drop: 1, keep: 2, lines: ['d'] });
  assert.deepEqual(screenDelta(['a'], ['x'], -5), { drop: 0, keep: 0, lines: ['x'] });
});

test('terminal: starts near the end of a long scrollback and ends when the session does', async () => {
  let total = 5000;
  let gone = false;
  const asked = [];
  const removed = [];
  const live = createLiveTerminals({
    remove: async (_m, id) => { removed.push(id); },
    find: async () => REX_ID,
    call: async (_m, _s, method, args) => {
      if (gone) throw new Error('block target default not found: session has no windows');
      if (method === 'size') return { columns: 80, rows: 2 };
      if (method !== 'format') return {};
      const { y } = args.area.from;
      asked.push(y);
      if (y >= total) throw new Error(`from: position screen 0,${y} is outside the terminal, whose screen rows are numbered 0 to ${total - 1} (status=400 code=bad_request)`);
      return { content: `${Array.from({ length: total - y }, (_, i) => y + i).join('\r\n')}\x1b[2;1H` };
    },
  });
  const sent = [];
  const res = Object.assign(new (await import('node:events')).EventEmitter(), {
    writableLength: 0, writeHead() {}, write: (s) => sent.push(s), end(s) { if (s) sent.push(s); this.emit('close'); },
  });
  const until = async (test) => { for (let i = 0; i < 300 && !test(); i += 1) await new Promise((r) => setTimeout(r, 10)); assert.ok(test()); };
  assert.equal(await live.watch({ id: 'pc' }, {}, res), true);
  await until(() => sent.length === 1);
  assert.deepEqual(asked.slice(0, 2), [1e9, 4400]);
  const event = (s) => JSON.parse(s.split('data: ')[1]);
  assert.equal(event(sent[0]).lines.length, 600);
  total += 1;
  await until(() => sent.length === 2);
  assert.deepEqual([event(sent[1]).drop, event(sent[1]).keep, event(sent[1]).lines.length], [0, 599, 2]); // the cursor moved off line 600
  gone = true;
  await until(() => /event: ended/.test(sent.at(-1)));
  assert.deepEqual(removed, [REX_ID]); // Rex keeps the empty session after `exit`
});

test('terminal: another machine is reached over one connection, and the CLI only when that fails', async () => {
  const cli = [];
  let error = null;
  const terminals = createTerminals({
    runRex: async (args, input) => { cli.push([args.join(' '), input]); return '{"via":"cli"}'; },
    connections: { call: async (...args) => { if (error) throw error; return { via: args.slice(0, 3).join(' ') }; } },
  });
  const pc = { id: 'pc', rex: 'pc-rex.example.ts.net' };
  assert.deepEqual(await terminals.call(pc, REX_ID, 'size'), { via: `https://pc-rex.example.ts.net ${REX_ID} size` });
  // It may have arrived, so typing it again through the CLI could run it twice.
  error = new Error('The connection to Rex closed.');
  await assert.rejects(terminals.call(pc, REX_ID, 'input', {}), /closed/);
  assert.equal(cli.length, 0);
  error = new NotConnected('refused');
  assert.deepEqual(await terminals.call(pc, REX_ID, 'input', { parts: [{ text: 'secret' }] }), { via: 'cli' });
  assert.equal(cli[0][0].includes('secret'), false);
  error = null;
  assert.deepEqual(await terminals.call(pc, REX_ID, 'size'), { via: 'cli' }); // for a while
  assert.deepEqual(await terminals.call({ id: 'mac', rex: true }, REX_ID, 'size'), { via: 'cli' });
  await assert.rejects(createRexConnections().call('http://127.0.0.1:1', REX_ID, 'size'), NotConnected);
});

/* ---------- Accounts ---------- */
test('accounts: charges roll forward without drifting, and trials come first', () => {
  assert.equal(nextCharge('2027-01-31', 'monthly', '2027-01-31'), '2027-01-31');
  assert.equal(nextCharge('2027-01-31', 'monthly', '2027-02-01'), '2027-02-28');
  assert.equal(nextCharge('2027-01-31', 'monthly', '2027-03-01'), '2027-03-31');
  assert.equal(nextCharge('2026-12-15', 'monthly', '2027-01-16'), '2027-02-15');
  assert.equal(nextCharge('2024-02-29', 'yearly', '2026-12-26'), '2027-02-28');
  assert.equal(nextCharge('2026-01-01', 'usage', '2026-12-26'), null);
  const a = validateAccount({ name: 'X', cycle: 'yearly', nextRenewal: '2027-01-02', trialEnds: '2026-12-30' });
  assert.deepEqual(accountDue(a, '2026-12-26'), { kind: 'trial', date: '2026-12-30', days: 4, soon: false });
  assert.deepEqual(accountDue(a, '2026-12-31'), { kind: 'renewal', date: '2027-01-02', days: 2, soon: true });
  assert.deepEqual(monthlyTotals([
    { cost: 120, currency: 'USD', cycle: 'yearly' }, { cost: 20, currency: 'USD', cycle: 'monthly' },
    { cost: 99, currency: 'SEK', cycle: 'usage' }, { cost: 5, currency: 'EUR', cycle: null },
  ]), { USD: 30, SEK: 99 });
});

test('accounts: validation cleans input and rejects unsafe links', () => {
  const a = validateAccount({ name: ' Vercel ', category: 'Hosting', url: 'vercel.com/dashboard', cost: '19,50', currency: 'usd', cycle: null, projects: ['a', ' ', 'a'], extra: 1 });
  assert.deepEqual(a, {
    name: 'Vercel', category: 'hosting', url: 'https://vercel.com/dashboard', billingUrl: null, cost: 19.5, currency: 'USD', cycle: null,
    nextRenewal: null, trialEnds: null, login: null, projects: ['a'], note: null, remind: true,
  });
  for (const bad of [{}, { name: 'x', url: 'javascript:alert(1)' }, { name: 'x', url: 'https://me:pw@x.com' }, { name: 'x', cost: -1 }, { name: 'x', cost: 'abc' },
    { name: 'x', currency: 'kr' }, { name: 'x', nextRenewal: '2027-02-30' }, { name: 'x', cycle: 'weekly' }]) {
    assert.throws(() => validateAccount(bad), JSON.stringify(bad));
  }
});

test('accounts: import skips known names, adds all or nothing, and survives a restart', (t) => {
  const dataDir = tempDir(t);
  const store = createAccountStore({ dataDir });
  store.add({ name: 'GitHub', note: 'mine' });
  assert.throws(() => store.importAll([{ name: 'New' }, { name: 'Bad', cost: 'x' }]), /Entry 2 \(Bad\)/);
  assert.equal(store.view().accounts.length, 1);
  assert.deepEqual(store.importAll([{ name: 'github' }, { name: 'New' }, { name: 'new' }]), { added: 1, skipped: 2 });
  const again = createAccountStore({ dataDir }).view().accounts;
  assert.deepEqual(again.map((a) => [a.name, a.note]), [['GitHub', 'mine'], ['New', null]]);

  t.mock.method(console, 'error', () => {});
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), '{broken');
  createAccountStore({ dataDir }).add({ name: 'Fresh' });
  const backup = fs.readdirSync(dataDir).find((f) => f.includes('.damaged-'));
  assert.equal(fs.readFileSync(path.join(dataDir, backup), 'utf8'), '{broken');
});

test('accounts: one reminder per charge, sent later if no device got it', async (t) => {
  const store = createAccountStore({ dataDir: tempDir(t) });
  store.add({ name: 'Soon', cycle: 'monthly', nextRenewal: '2027-01-12', cost: 20, currency: 'USD' });
  store.add({ name: 'Domain', cycle: 'yearly', nextRenewal: '2027-01-16' });
  store.add({ name: 'Later', cycle: 'monthly', nextRenewal: '2027-01-20' });
  store.add({ name: 'Muted', cycle: 'monthly', nextRenewal: '2027-01-11', remind: false });
  const messages = [];
  const send = (sent) => async (m) => { messages.push(m); return { sent }; };
  assert.equal(await store.sendReminders(send(1), new Date(2027, 0, 10, 3)), 0); // at night
  assert.equal(await store.sendReminders(send(0), new Date(2027, 0, 10, 10)), 0);
  assert.equal(await store.sendReminders(send(1), new Date(2027, 0, 10, 11)), 2);
  assert.equal(await store.sendReminders(send(1), new Date(2027, 0, 11, 11)), 0);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].body, 'Soon renews in 2 days, 20 USD\nDomain renews in 6 days');
  // The next month is a new charge.
  assert.equal(await store.sendReminders(send(1), new Date(2027, 1, 12, 11)), 1);
  assert.equal(messages[2].title, 'Soon renews today');
});

test('logos: only public sites are contacted', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.4', '192.168.1.50', '100.100.1.1', '169.254.169.254', '172.20.0.1', '::1', 'fd7a:115c::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  assert.equal(isPublicAddress('1.1.1.1'), true);
  assert.equal(isPublicAddress('2606:4700::1111'), true);
  for (const url of ['http://example.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://localhost/']) await assert.rejects(publicGet(url), url);
  assert.equal(logoHost({ url: 'https://www.vercel.com/x' }), 'vercel.com');
  assert.equal(logoHost({ url: 'https://192.168.1.2/' }), null);
  assert.equal(logoHost({ url: null, billingUrl: null }), null);
});

test('logos: picks the best icon, ignores pages posing as images, and falls back to the parent site', async (t) => {
  const page = `<link rel="icon" sizes="32x32" href="/32.png"><link rel='icon' type="image/svg+xml" href="/i.svg?a=1&amp;b=2">
    <link rel="stylesheet" href="/x.css"><link rel="apple-touch-icon" href="touch.png"><link rel="icon" href="data:image/png;base64,AA">`;
  assert.deepEqual(iconLinks(page, 'https://x.com/a/'), ['https://x.com/a/touch.png', 'https://x.com/i.svg?a=1&b=2', 'https://x.com/32.png']);
  assert.equal(imageType(Buffer.from('<!doctype html><svg></svg>')), null);
  assert.equal(imageType(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="x"></svg>')), 'image/svg+xml');

  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(16)]);
  const get = async (url) => {
    if (url === 'https://x.com/favicon.ico') return { status: 200, complete: true, url, body: png };
    if (url.startsWith('https://app.x.com')) return { status: 200, complete: true, url, body: Buffer.from('<html>Sign in, please</html>') };
    throw new Error('offline');
  };
  assert.deepEqual(await findLogo('app.x.com', get), { type: 'image/png', body: png });
  assert.equal(await findLogo('y.com', get), null);

  const dataDir = tempDir(t);
  const calls = [];
  const options = { dataDir, find: async (host) => { calls.push(host); return host === 'x.com' ? { type: 'image/png', body: png } : null; } };
  const store = createLogoStore(options);
  const x = { url: 'https://x.com/' };
  assert.equal(store.keyFor(x), null);
  store.keyFor({ url: 'https://none.com/' });
  while (store.isLoading()) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(store.read(store.keyFor(x)), { type: 'image/png', body: png });
  assert.equal(store.read('constructor'), null);
  // Remembered after a restart, including sites without a logo.
  const again = createLogoStore(options);
  assert.ok(again.keyFor(x));
  assert.equal(again.keyFor({ url: 'https://none.com/' }), null);
  assert.deepEqual(calls, ['x.com', 'none.com']);
});

test('Hub API guards and serves accounts', async (t) => {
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
  const call = async (method, target = '', body, headers = { 'X-Fleet-Action': '1' }) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/accounts${target}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  assert.equal((await call('POST', '', { name: 'x' }, {})).status, 403);
  // An unregistered device behind the local proxy sees nothing.
  assert.equal((await call('GET', '', undefined, { 'X-Forwarded-For': '100.99.99.99' })).status, 403);
  assert.equal((await call('POST', '', { name: '' })).status, 400);
  const { data: { id } } = await call('POST', '', { name: 'Vercel', cost: 20, currency: 'USD', cycle: 'monthly' });
  assert.equal((await call('POST', `/${id}`, { name: 'Vercel', cost: 25, currency: 'USD', cycle: 'monthly' })).status, 200);
  assert.deepEqual((await call('POST', '/import', { accounts: [{ name: 'vercel' }, { name: 'Neon' }] })).data, { ok: true, added: 1, skipped: 1 });
  const { data } = await call('GET');
  assert.deepEqual([data.accounts.map((a) => a.name), data.monthly, data.reminderDevices], [['Vercel', 'Neon'], { USD: 25 }, 0]);
  assert.equal((await call('DELETE', `/${id}`)).status, 200);
  assert.equal((await call('DELETE', `/${id}`)).status, 404);
  assert.equal((await call('GET')).data.accounts.length, 1);
});

/* ---------- Drop Shrink ---------- */
/** EXIF block with a rotation tag and a GPS position whose latitude is stored as 59/1. */
const edges = (...list) => ({ edges: list.map((node) => ({ node })) });
const cloudApp = (over = {}) => ({
  id: 'railway-api', key: 'k', name: 'api', group: 'proj', url: 'https://api.example.com', state: 'running', site: { ok: true, text: '80 ms' },
  deploy: { id: 'd1', result: 'ok', at: '2026-12-26T10:00:00Z', commit: 'abcdef1234', message: 'Fix', url: null }, parts: [], dashboardUrl: 'https://railway.com/x', ...over,
});

test('cloud: Railway apps get their databases, main environment and live state', () => {
  const live = (status = 'RUNNING') => [{ id: 'a', status: 'SUCCESS', instances: [{ status }] }];
  const instance = (over) => ({ serviceId: over.serviceName, domains: { serviceDomains: [], customDomains: [] }, activeDeployments: [], latestDeployment: null, ...over });
  const apps = railwayApps([{
    id: 'p1', name: 'Shop', primaryEnvironmentId: 'prod',
    buckets: edges({ id: 'b1', name: 'uploads' }, { id: 'b2', name: 'unknown-size' }),
    environments: edges(
      { id: 'pr-1', isEphemeral: true, serviceInstances: edges(instance({ serviceName: 'preview' })) },
      { id: 'prod', volumeInstances: edges({ serviceId: 'Postgres', currentSizeMB: 4700, sizeMB: 5000 }), serviceInstances: edges(
        instance({ serviceName: 'Postgres', source: { image: 'postgres:18' }, activeDeployments: live() }),
        instance({
          serviceName: 'web', healthcheckPath: '/health', activeDeployments: live(),
          domains: { serviceDomains: [{ domain: 'web.up.railway.app' }], customDomains: [{ domain: 'shop.example.com' }] },
          latestDeployment: { id: 'd2', status: 'FAILED', createdAt: '2026-12-26T10:00:00Z', meta: { repo: 'me/shop', commitHash: 'abc', commitMessage: 'Title\n\nBody' } },
        }),
        instance({ serviceName: 'sleepy', sleepApplication: true, domains: { serviceDomains: [{ domain: 's.up.railway.app' }], customDomains: [] } }),
      ) },
    ),
  }, { id: 'p2', name: 'Gone', deletedAt: '2026-01-01', environments: edges() }], { b1: { sizeBytes: '2500000000', objectCount: '1200' } });
  assert.deepEqual(apps.map((a) => a.name), ['web', 'sleepy']);
  assert.equal(apps[0].checkUrl, 'https://shop.example.com/health');
  assert.deepEqual(apps[0].parts, [{ name: 'Postgres', icon: 'postgres', state: 'running', version: '18', disk: { usedMB: 4700, totalMB: 5000 } }]);
  const page = cloudService({ ...apps[0], id: 'railway-web', site: { ok: true, text: '80 ms' } }, { id: 'railway', name: 'Railway' });
  assert.deepEqual(page.facts, [
    { label: 'Response', value: '80 ms' }, { label: 'Last deploy', at: '2026-12-26T10:00:00Z' }, { label: 'Storage', value: '7.2 GB', tone: 'warn' },
  ]);
  assert.equal(page.alert.text, 'The previous version is still running and answers in 80 ms.');
  assert.deepEqual(page.sections.map((s) => s.title), ['Runs on']);
  assert.deepEqual(page.sections[0].rows.map((r) => [r.label, r.value, r.sub]), [
    ['Railway', 'Running', 'Hosts the app'],
    ['GitHub', 'Failed', 'Title'],
    ['Postgres', 'Almost full', 'Version 18 · 4.7 GB of 5 GB used'],
    ['uploads', '2.5 GB', 'Bucket · 1,200 files'],
  ]);
  assert.equal(apps[0].deploy.result, 'failed');
  assert.equal(apps[0].deploy.message, 'Title');
  assert.equal(apps[1].checkUrl, null); // a check would wake it
  assert.equal(apps[1].state, 'off');

  assert.equal(railwayState({ activeDeployments: live('CRASHED') }), 'crashed');
  assert.equal(railwayState({ activeDeployments: live('RESTARTING') }), 'starting');
  assert.equal(railwayState({ activeDeployments: live('EXITED'), cronSchedule: '0 * * * *' }), 'running');
  assert.equal(railwayState({ activeDeployments: [], latestDeployment: { status: 'FAILED' } }), 'off');
});

test('cloud: a Cloudflare Worker takes its domain and its GitHub Actions result', async () => {
  const answers = {
    '/accounts': [{ id: 'acc' }],
    '/accounts/acc/workers/scripts': [{ id: 'site' }],
    '/accounts/acc/workers/domains': [{ service: 'site', hostname: 'example.com' }],
    '/accounts/acc/workers/scripts/site/deployments': { deployments: [{ id: 'v1', created_on: '2026-12-01T10:00:00Z' }] },
  };
  const load = (options, run) => cloudflare.load({
    token: 't', options, githubRun: async () => run,
    fetchJson: async (url) => ({ result: answers[url.replace('https://api.cloudflare.com/client/v4', '')] }),
  });
  const [plain] = await load({}, null);
  assert.equal(plain.name, 'example.com');
  assert.equal(plain.deploy.at, '2026-12-01T10:00:00Z');
  const workers = { site: { repo: 'me/site', workflow: 'deploy.yml' } };
  const [failed] = await load({ workers }, { id: 7, status: 'completed', conclusion: 'failure', html_url: 'https://github.com/me/site/actions/runs/7' });
  assert.equal(failed.state, 'running');
  assert.equal(failed.deploy.result, 'failed');
});

test('cloud: apps that were never deployed are off, not broken', () => {
  const view = (over, opts) => cloudService(cloudApp(over), { name: 'Railway' }, opts);
  const pick = ({ running, degraded, statusText }) => [running, degraded, statusText];
  assert.deepEqual(pick(view()), [true, false, 'Running']);
  assert.deepEqual(pick(view({ state: 'off', site: null, deploy: null })), [false, false, 'Not deployed']);
  assert.deepEqual(pick(view({ site: { ok: false, text: 'HTTP 502' } })), [false, true, 'Not responding']);
  assert.deepEqual(pick(view({ deploy: { ...cloudApp().deploy, result: 'failed' } })), [true, true, 'Running · Deploy failed']);
  assert.deepEqual(pick(view({ parts: [{ name: 'Postgres', state: 'crashed' }] })), [true, true, 'Postgres crashed']);
  assert.deepEqual(pick(view({}, { stale: true })), [false, true, 'Status unknown']);
  const alert = (over, opts) => view(over, opts).alert?.title;
  assert.equal(alert(), undefined);
  assert.equal(alert({ state: 'off', site: null, deploy: null }), undefined);
  assert.equal(alert({ state: 'crashed', site: null }), 'The app crashed');
  assert.equal(alert({ site: { ok: false, text: 'HTTP 502' } }), 'The website is not responding');
  assert.equal(alert({}, { stale: true }), 'Status unknown');
  assert.equal(view({}, { icon: 'lumex' }).icon, 'lumex');
  assert.equal(view().startAction, null);
  assert.equal(view().stopAction, null);
});

test('cloud: alerts once per problem, and never for old ones or a single slow check', () => {
  let known;
  const step = (over) => {
    const { next, messages } = cloudAlerts(cloudApp(over), known);
    known = next;
    return messages.map((m) => m.title);
  };
  const failed = (id) => ({ deploy: { ...cloudApp().deploy, id, result: 'failed' } });
  const noAnswer = { site: { ok: false, text: 'Timed out' } };
  const crashed = { state: 'crashed', site: null };
  assert.deepEqual(step(failed('old')), []);
  assert.deepEqual(step(failed('old')), []);
  assert.deepEqual(step(failed('new')), ['api: deploy failed']);
  assert.deepEqual(step(failed('new')), []);
  assert.deepEqual(step(noAnswer), []);
  assert.deepEqual(step(), []);
  assert.deepEqual(step(noAnswer), []);
  assert.deepEqual(step(noAnswer), ['api is down']);
  assert.deepEqual(step(noAnswer), []);
  assert.deepEqual(step(), ['api is back up']);
  // Crash loop
  assert.deepEqual([crashed, crashed, { state: 'starting', site: null }, crashed].flatMap(step), ['api is down']);
  // Taken offline on purpose
  assert.deepEqual(step({ state: 'off', site: null, deploy: null }), []);
});

test('cloud: poller hides apps, survives an outage and remembers alerts across restarts', async (t) => {
  const dataDir = tempDir(t);
  t.mock.method(console, 'error', () => {});
  let clock = 1_000_000;
  let apps = [cloudApp(), cloudApp({ key: 'k2', name: 'old thing' })];
  let site = { ok: true, text: '10 ms' };
  const sent = [];
  const make = () => createCloud({
    dataDir, now: () => clock,
    config: { railway: {}, hidden: ['railway-old-thing'] },
    notify: async (m) => { sent.push(m); },
    providers: { railway: { id: 'railway', name: 'Railway', load: async () => { if (!apps) throw new Error('fetch failed'); return apps.map((a) => ({ ...a, checkUrl: a.url })); } } },
    deps: { readToken: async () => 't', checkSite: async () => site },
  });
  let cloud = make();
  assert.deepEqual(cloud.services(), []);
  await cloud.refresh();
  assert.deepEqual(cloud.services().map((s) => s.id), ['railway-api']);

  const saved = apps;
  apps = null; // the Hub is offline
  for (let i = 0; i < 3; i += 1) await cloud.refresh();
  assert.equal(cloud.services()[0].statusText, 'Running');
  clock += 6 * 60_000;
  assert.equal(cloud.services()[0].statusText, 'Status unknown');
  assert.deepEqual(sent, []);

  apps = saved;
  site = { ok: false, text: 'HTTP 502' };
  await cloud.refresh();
  cloud = make();
  await cloud.refresh();
  assert.deepEqual(sent.map((m) => [m.title, m.url]), [['api is down', '/#/service/railway-api']]);

  apps = null;
  cloud = make();
  await cloud.refresh();
  assert.deepEqual(cloud.services().map((s) => [s.id, s.statusText]), [['railway', 'Not answering']]);
});

test('cloud: launching wakes, or deploys once after a yes, and follows it until the site answers', async (t) => {
  let app = { ...cloudApp({ name: 'notes', state: 'off', site: null, deploy: null }), key: 'svc', environmentId: 'env', healthUrl: 'https://notes.example.com/health' };
  let result = 'deploying';
  let siteOk = false;
  const deploys = [];
  const checked = [];
  const sent = [];
  const cloud = createCloud({
    dataDir: tempDir(t), config: { railway: {}, gdrive: { remote: 'g' }, hidden: ['railway-notes'] }, notify: async (m) => { sent.push(m); },
    providers: {
      gdrive,
      railway: {
        id: 'railway', name: 'Railway', load: async () => [app],
        deploy: async ({ app: target }) => { deploys.push([target.key, target.environmentId]); return 'd9'; },
        deployResult: async ({ deploymentId }) => { assert.equal(deploymentId, 'd9'); return result; },
      },
    },
    deps: { readToken: async () => 't', rcloneAbout: async () => ({ used: 1 }), checkSite: async (url) => { checked.push(url); return { ok: siteOk, text: '' }; }, checkEveryMs: 5 },
  });
  const until = async (phase) => {
    for (let i = 0; i < 200 && cloud.launchStatus('railway-notes').phase !== phase; i += 1) await new Promise((r) => { setTimeout(r, 5); });
    return cloud.launchStatus('railway-notes');
  };
  await cloud.refresh();
  assert.deepEqual(cloud.services().map((s) => s.id), ['gdrive-google-drive']);
  assert.deepEqual(cloud.projects().map((s) => [s.id, s.launch]), [['railway-notes', 'deploy']]);
  assert.equal(await cloud.launch('railway-nope'), null);

  assert.equal((await cloud.launch('railway-notes')).phase, 'confirm');
  assert.deepEqual(deploys, []);
  const [page, press] = await Promise.all([cloud.launch('railway-notes'), cloud.launch('railway-notes', { deploy: true }), cloud.launch('railway-notes', { deploy: true })]);
  assert.deepEqual([page.phase, press.phase], ['confirm', 'starting']);
  assert.equal((await cloud.launch('railway-notes', { deploy: true })).phase, 'starting');
  assert.deepEqual(deploys, [['svc', 'env']]);
  const shown = () => { const [p] = cloud.projects(); return [p.statusText, p.launching, p.alert?.title]; };
  assert.deepEqual(shown(), ['Deploying', 'Deploying', undefined]);
  assert.deepEqual([cloud.launchStatus('railway-notes').url, checked], [null, []]); // not contacted before it's deployed
  result = 'ok';
  siteOk = true;
  assert.equal((await until('ready')).url, app.url);
  assert.deepEqual(checked, ['https://notes.example.com/health']);

  app = { ...app, state: 'sleeping' };
  await cloud.refresh();
  assert.deepEqual(shown(), ['Sleeping', null, undefined]);
  siteOk = false;
  assert.equal((await cloud.launch('railway-notes')).phase, 'starting');
  siteOk = true;
  await until('ready');
  assert.equal(deploys.length, 1);

  app = { ...app, state: 'off' };
  result = 'failed';
  await cloud.launch('railway-notes', { deploy: true });
  assert.equal((await until('failed')).error, 'The deploy failed.');
  await cloud.refresh();
  await new Promise((r) => { setTimeout(r, 5); });
  assert.deepEqual(shown(), ['Launch failed', null, 'The launch failed']);
  assert.deepEqual(sent, []); // hidden apps never alert
});

test('cloud: takes an app offline once, but never a watched one', async (t) => {
  let live = ['d1'];
  const removed = [];
  let refuse = true;
  let slow = false;
  const cloud = createCloud({
    dataDir: tempDir(t), config: { railway: {}, hidden: ['railway-notes'] },
    providers: { railway: {
      id: 'railway', name: 'Railway',
      load: async () => [cloudApp({ key: 'a', name: 'notes', activeIds: live, state: live.length ? 'running' : 'off' }), cloudApp({ key: 'b', name: 'watched', activeIds: ['w'] })],
      remove: async ({ app }) => { if (refuse) throw new Error('Not Authorized'); removed.push(...app.activeIds); if (slow) throw new DOMException('Too slow', 'TimeoutError'); },
    } },
    deps: { readToken: async () => 't', checkSite: async () => ({ ok: true, text: '' }), checkEveryMs: 5 },
  });
  const notes = () => cloud.projects().find((p) => p.id === 'railway-notes');
  await cloud.refresh();
  assert.deepEqual(cloud.projects().map((p) => [p.id, p.removable]), [['railway-notes', true], ['railway-watched', false]]);
  await assert.rejects(cloud.remove('railway-watched'), /watched/);
  assert.equal(await cloud.remove('railway-nope'), false);
  await assert.rejects(cloud.remove('railway-notes'), /Not Authorized/);
  assert.equal(notes().statusText, 'Running');
  refuse = false;
  slow = true; // Railway does it, but answers too late
  assert.equal(await cloud.remove('railway-notes'), true);
  await cloud.remove('railway-notes');
  assert.deepEqual([removed, notes().statusText, notes().removable], [['d1'], 'Going offline', false]);
  await assert.rejects(cloud.launch('railway-notes'), /going offline/);
  live = [];
  for (let i = 0; i < 200 && notes().removing; i += 1) await new Promise((r) => { setTimeout(r, 5); });
  assert.equal(notes().running, false);
  await assert.rejects(cloud.remove('railway-notes'), /Nothing is deployed/);
});

test('cloud: Railway deploys the right service and reports how it went', async () => {
  const bodies = [];
  const answer = (data) => async (_url, { body }) => { bodies.push(body); return data; };
  assert.equal(await railway.deploy({ token: 't', app: { key: 's1', environmentId: 'e1' }, fetchJson: answer({ data: { serviceInstanceDeployV2: 'd1' } }) }), 'd1');
  assert.deepEqual(bodies[0].variables, { service: 's1', env: 'e1' });
  await railway.remove({ token: 't', app: { activeIds: ['d1'] }, fetchJson: answer({ data: { deploymentRemove: true } }) });
  assert.match(bodies[1].query, /deploymentRemove/);
  assert.deepEqual(bodies[1].variables, { id: 'd1' });
  await assert.rejects(railway.deploy({ token: 't', app: {}, fetchJson: answer({ errors: [{ message: 'Not Authorized' }] }) }), /Not Authorized/);
  const results = [];
  for (const status of ['QUEUED', 'BUILDING', 'SUCCESS', 'SLEEPING', 'FAILED', 'CRASHED']) results.push(await railway.deployResult({ fetchJson: answer({ data: { deployment: { status } } }) }));
  assert.deepEqual(results, ['deploying', 'deploying', 'ok', 'ok', 'failed', 'failed']);
});

test('quick access: pins keep their order, have a limit and survive a restart', (t) => {
  const file = path.join(tempDir(t), 'prefs.json');
  const store = createPrefsStore(file, []);
  for (const id of ['b', 'a', 'b']) store.setQuickAccess(id, true);
  store.setQuickAccess('missing', false);
  assert.deepEqual(createPrefsStore(file, []).get().quickAccess, ['b', 'a']);
  store.setQuickAccess('b', false);
  assert.deepEqual(store.get().quickAccess, ['a']);
  for (let i = 1; i < MAX_QUICK_ACCESS; i += 1) store.setQuickAccess(`p${i}`, true);
  assert.throws(() => store.setQuickAccess('more', true), /Unpin/);
});

test('cloud: Google Drive shows total and used storage without a token', async (t) => {
  const TB = 1024 ** 4;
  let about = { total: 5 * TB, used: 2.5 * TB, other: 0.5 * TB, trashed: 0 };
  const cloud = createCloud({
    dataDir: tempDir(t), config: { gdrive: { remote: 'gdrive' } },
    deps: { readToken: async () => { throw new Error('should not be read'); }, rcloneAbout: async () => about },
  });
  const show = async () => { await cloud.refresh(); return cloud.services()[0]; };
  let svc = await show();
  assert.deepEqual([svc.icon, svc.running, svc.degraded, svc.statusText, svc.alert], ['gdrive', true, false, '3 TB of 5 TB used', null]);
  assert.deepEqual([svc.facts, svc.usage], [[], { label: 'Storage', value: '3 TB of 5 TB', note: '2 TB free', pct: 60, tone: null }]);
  about = { ...about, used: 4.2 * TB };
  svc = await show();
  assert.deepEqual([svc.degraded, svc.alert.title, svc.usage.tone], [true, 'Storage is almost full', 'warn']);
  about = { used: 2 * TB }; // no limit
  svc = await show();
  assert.deepEqual([svc.statusText, svc.facts, svc.usage], ['2 TB used', [], null]);
  const [app] = await gdrive.load({ options: {}, rcloneAbout: async () => ({ used: 1 }) });
  assert.equal(gdrive.service({ ...app, id: 'x' }, { stale: true }).statusText, 'Status unknown');
  assert.throws(() => validateCloudConfig({ gdrive: {} }), /rclone remote/);
  assert.throws(() => validateCloudConfig({ gdrive: { remote: '--config' } }), /rclone remote/);
});

test('cloud: config is checked, ids stay unique, and no cloud config means no services', async (t) => {
  assert.equal(validateCloudConfig(undefined), null);
  assert.throws(() => validateCloudConfig({ heroku: {} }), /Unknown cloud provider/);
  assert.throws(() => validateCloudConfig({ railway: { token: 'x' } }), /Keychain/);
  assert.throws(() => validateCloudConfig({ cloudflare: { workers: { a: { repo: '../x/y', workflow: 'd.yml' } } } }), /owner\/name/);
  assert.deepEqual(withIds('railway', [{ name: 'API', group: 'One' }, { name: 'api', group: 'Two' }, { name: 'web', group: 'One' }]).map((a) => a.id),
    ['railway-api-one', 'railway-api-two', 'railway-web']);
  assert.deepEqual(createCloud({ dataDir: tempDir(t) }).services(), []);
});

test('cloud: any answer from the app counts as up, except server errors and Railway\'s placeholder', async () => {
  const check = (status, headers) => checkSite('https://example.com', async () => new Response(null, { status, headers }));
  assert.equal((await check(404)).ok, true);
  assert.equal((await check(302)).ok, true);
  assert.deepEqual(await check(503), { ok: false, text: 'HTTP 503' });
  assert.deepEqual(await check(404, { 'x-railway-fallback': 'true' }), { ok: false, text: 'No app answering' });
  assert.deepEqual(await checkSite('https://example.com', async () => { throw new TypeError('fetch failed'); }), { ok: false, text: 'No answer' });
});

function exifWithGps() {
  const b = Buffer.alloc(100);
  b.write('II*\0', 0, 'latin1');
  b.writeUInt32LE(8, 4);
  b.writeUInt16LE(2, 8);
  const entry = (at, tag, type, count, value) => {
    b.writeUInt16LE(tag, at); b.writeUInt16LE(type, at + 2); b.writeUInt32LE(count, at + 4); b.writeUInt32LE(value, at + 8);
  };
  entry(10, 0x0112, 3, 1, 6);
  entry(22, 0x8825, 4, 1, 38);
  b.writeUInt16LE(1, 38);
  entry(40, 0x0002, 5, 3, 60);
  for (let i = 0; i < 3; i += 1) { b.writeUInt32LE(59, 60 + i * 8); b.writeUInt32LE(1, 64 + i * 8); }
  return b;
}

function jpegWithExif(jpeg) {
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifWithGps()]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
}

const VIDEO_INFO = { duration: 60, width: 3840, height: 2160, fps: 30, videoIndex: 0, audioIndex: 1, videoBitrate: 45_000_000, codec: 'hevc', tenBit: false, hdr: false };

test('shrink picks media kinds and only accepts known presets', () => {
  assert.deepEqual(classifyMedia('IMG_1.HEIC', ''), { kind: 'photo', ext: '.heic' });
  assert.deepEqual(classifyMedia('clip', 'video/quicktime'), { kind: 'video', ext: '.mov' });
  for (const name of ['a.gif', 'a.svg', 'list.m3u8', 'doc.pdf']) assert.equal(classifyMedia(name, 'video/mp4'), null);
  assert.deepEqual(validateShrinkOptions('video', { preset: 'fit', fitMb: '25' }), { preset: 'fit', fitMb: 25 });
  for (const bad of [{ preset: 'fit', fitMb: 9999 }, { preset: 'share' }, { preset: 'constructor' }, {}]) {
    assert.throws(() => validateShrinkOptions('video', bad));
  }
});

test('shrink plans sizes without upscaling, wasting quality or missing the size limit', () => {
  const big = planVideo(VIDEO_INFO, { preset: 'smaller' }, 340e6);
  assert.deepEqual([big.width, big.height, big.bitrate], [1920, 1080, 6_000_000]);
  const portrait = planVideo({ ...VIDEO_INFO, width: 2160, height: 3840 }, { preset: 'smallest' }, 340e6);
  assert.deepEqual([portrait.width, portrait.height], [720, 1280]);
  const small = planVideo({ ...VIDEO_INFO, width: 640, height: 480, videoBitrate: 5e6 }, { preset: 'smaller' }, 40e6);
  assert.deepEqual([small.width, small.height], [640, 480]);
  assert.equal(planVideo({ ...VIDEO_INFO, videoBitrate: 1e6 }, { preset: 'smaller' }, 8e6).skip, true);

  const fit = planVideo(VIDEO_INFO, { preset: 'fit', fitMb: 10 }, 340e6);
  assert.ok(((fit.bitrate + fit.audioRate) * 60) / 8 < 10e6);
  assert.ok(fit.height < 1080);
  assert.equal(planVideo(VIDEO_INFO, { preset: 'fit', fitMb: 10 }, 9e6).skip, true);
  assert.throws(() => planVideo({ ...VIDEO_INFO, duration: 7200 }, { preset: 'fit', fitMb: 10 }, 9e9), /too long/);
});

test('shrink converts HDR colours for H.264 and keeps HDR for HEVC', () => {
  const info = { ...VIDEO_INFO, hdr: true, tenBit: true };
  const args = (preset, over) => videoArgs({ input: 'in', output: 'out', info, plan: planVideo(info, { preset }, 340e6), keepLocation: false, ...over }).join(' ');
  assert.match(args('compatible'), /scale_vt=color_matrix=bt709/);
  assert.match(args('smaller'), /main10/);
  assert.doesNotMatch(args('smaller'), /scale_vt/);
  assert.match(args('smaller'), /-map_metadata -1/);
  assert.match(args('smaller', { keepLocation: true }), /-map_metadata 0/);
});

test('scrubLocation clears GPS in place but keeps rotation, and survives broken data', () => {
  const file = Buffer.concat([Buffer.from('junk'), exifWithGps(), Buffer.from('<x:xmpmeta>exif:GPSLatitude="59"</x:xmpmeta>')]);
  const { length } = file;
  assert.equal(scrubLocation(file), 2);
  assert.equal(file.length, length);
  assert.equal(file.readUInt16LE(4 + 18), 6);
  assert.ok(file.subarray(4 + 38, 4 + 84).every((b) => b === 0));
  assert.ok(!file.includes('GPSLatitude'));
  assert.doesNotThrow(() => scrubLocation(Buffer.from('II*\0\xff\xff\xff\xff\xff', 'latin1')));
  assert.doesNotThrow(() => scrubLocation(Buffer.from('MM\0*', 'latin1')));
});

test('batchMessage sums up a batch without file names', () => {
  const MB = 1_048_576;
  assert.equal(batchMessage([
    { status: 'done', kind: 'photo', name: 'secret.jpg', before: 3 * MB, after: MB },
    { status: 'done', kind: 'photo', before: 3 * MB, after: MB },
    { status: 'skipped', kind: 'photo' },
    { status: 'failed', kind: 'video' },
  ]), '2 photos ready, 6 MB → 2 MB · 1 already small · 1 failed');
});

test('Drop payload hides shrink jobs from other devices, and jobs can be cancelled', async (t) => {
  const dir = tempDir(t);
  const store = createDropStore({ dataDir: dir, targets: [{ id: 'mac', name: 'Mac', kind: 'mac' }, { id: 'pc', name: 'PC', kind: 'pc' }] });
  const slow = path.join(dir, 'slow.sh');
  fs.writeFileSync(slow, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const shrinker = createShrinker({
    dataDir: dir, dropStore: store, maxFileBytes: 1000, maxTotalBytes: 1500,
    detected: { tools: { sips: slow }, available: { video: false, photo: true, web: false } },
  });
  t.after(() => shrinker.close());
  const { Readable } = await import('node:stream');
  const add = (size, over = {}) => shrinker.add(Readable.from([Buffer.alloc(size, 1)]), { fileName: 'a.jpg', preset: 'share', owner: 'mac', ...over });
  const first = await add(800);
  const second = await add(100);
  assert.deepEqual(shrinker.view('mac').jobs.map((j) => j.status), ['running', 'queued']);
  assert.deepEqual(shrinker.view('pc').jobs, []);
  assert.deepEqual(shrinker.view(null).jobs, []);
  await assert.rejects(add(1200), /maximum size/);
  await assert.rejects(add(900), /quota/); // waiting uploads count toward the limit
  await assert.rejects(add(10, { target: 'nobody' }), /Unknown device/);
  await assert.rejects(add(10, { fileName: 'a.mp4', preset: 'smaller' }), /no tool/);
  await assert.rejects(add(10, { preset: 'web' }), /WebP/);
  assert.equal(shrinker.remove(first.id, 'pc'), false);
  assert.equal(shrinker.remove(first.id, 'mac'), true);
  assert.equal(shrinker.remove(second.id, 'mac'), true);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'shrink')), []);
  assert.equal(store.list().items.length, 0);
});

const { tools: shrinkTools, available: canShrink } = detectShrinkTools();
test('Hub shrinks a real photo and video end to end', { skip: !canShrink.web && 'needs ffmpeg, sips and cwebp' }, async (t) => {
  const dir = tempDir(t);
  const make = async (args) => {
    const child = spawn(shrinkTools.ffmpeg, ['-v', 'error', '-y', ...args], { stdio: 'inherit' });
    assert.equal((await once(child, 'close'))[0], 0);
  };
  const photo = path.join(dir, 'p.jpg');
  const clip = path.join(dir, 'c.mov');
  await make(['-f', 'lavfi', '-i', 'testsrc2=s=4000x3000,noise=alls=30', '-frames:v', '1', '-q:v', '2', photo]);
  await make(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=3,noise=alls=40:allf=t', '-f', 'lavfi', '-i', 'sine=d=3', '-c:v', 'libx264', '-b:v', '45M', '-preset', 'ultrafast', '-c:a', 'aac', '-metadata', 'location=+59.3293+018.0686/', clip]);
  const photoBytes = jpegWithExif(fs.readFileSync(photo));
  assert.ok(fs.statSync(clip).size > 10e6);

  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }, { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: 'http://127.0.0.1:9', macAddress: '02:00:00:00:00:01' }] }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');
  const base = `http://127.0.0.1:${port}`;
  const send = (body, headers) => fetch(`${base}/api/drop/shrink`, { method: 'POST', body, headers: { 'X-Fleet-Action': '1', 'X-Shrink-Batch': 'testbatch', 'X-Shrink-Batch-Size': '3', ...headers } });

  assert.equal((await fetch(`${base}/api/drop/shrink`, { method: 'POST', body: 'x' })).status, 403);
  assert.equal((await send('x', { 'X-Drop-Name': 'a.pdf', 'X-Shrink-Preset': 'share' })).status, 415);
  assert.equal((await send('x', { 'X-Drop-Name': 'a.jpg', 'X-Shrink-Preset': '-i /etc/passwd' })).status, 400);
  assert.equal((await send(photoBytes, { 'X-Drop-Name': 'p.jpg', 'X-Shrink-Preset': 'share', 'X-Drop-Target': 'me' })).status, 202);
  assert.equal((await send(fs.readFileSync(clip), { 'X-Drop-Name': 'c.mov', 'X-Shrink-Preset': 'fit', 'X-Shrink-Mb': '10', 'X-Drop-Target': 'pc' })).status, 202);
  assert.equal((await send('not a photo', { 'X-Drop-Name': 'bad.jpg', 'X-Shrink-Preset': 'share' })).status, 202);

  let drop;
  for (let i = 0; i < 300; i += 1) {
    drop = await (await fetch(`${base}/api/drop`)).json();
    if (!drop.shrink.jobs.some((j) => ['queued', 'running'].includes(j.status))) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.deepEqual(drop.shrink.jobs.map((j) => [j.name, j.status]), [['bad.jpg', 'failed']]);
  assert.deepEqual(drop.items.map((i) => i.fileName), ['p-small.jpg']); // back to this device
  assert.deepEqual(drop.sent.map((i) => [i.fileName, i.target]), [['c-small.mp4', 'pc']]);
  assert.equal(drop.items[0].originalSize, photoBytes.length);
  assert.ok(drop.sent[0].size <= 10_000_000);

  const out = Buffer.from(await (await fetch(`${base}/api/drop/${drop.items[0].id}/file`)).arrayBuffer());
  assert.ok(out.length < photoBytes.length);
  const rational59 = (big) => { const b = Buffer.alloc(8); if (big) { b.writeUInt32BE(59); b.writeUInt32BE(1, 4); } else { b.writeUInt32LE(59); b.writeUInt32LE(1, 4); } return b; };
  assert.ok(photoBytes.includes(rational59(false)));
  assert.ok(!out.includes(rational59(false)) && !out.includes(rational59(true)));
  const after = path.join(dir, 'gps-out.jpg');
  fs.writeFileSync(after, out);
  const readProps = async (file) => {
    const child = spawn('/usr/bin/sips', ['-g', 'all', file], { stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    await once(child, 'close');
    return text;
  };
  assert.match(await readProps(after), /pixelWidth: 2048/);
  const clipOut = Buffer.from(await (await fetch(`${base}/api/drop/${drop.sent[0].id}/file`)).arrayBuffer());
  assert.ok(fs.readFileSync(clip).includes('+59.3293'));
  assert.ok(!clipOut.includes('+59.3293'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'drop', 'shrink')), []);

  const dismiss = (id) => fetch(`${base}/api/drop/shrink/${id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } });
  assert.equal((await dismiss(drop.shrink.jobs[0].id)).status, 200);
  assert.equal((await dismiss(drop.shrink.jobs[0].id)).status, 404);
});

/* ---------- Performance, Caching, Compression, Smart Views & Fleet SSE ---------- */
function rawHttpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

test('Hub static assets negotiate Brotli/Gzip, return ETag/304, and logos cache in memory with SVG compression', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json');
  const dropDir = path.join(dir, 'drop');
  fs.writeFileSync(configPath, JSON.stringify({ machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }] }));

  // Pre-seed an SVG logo in dropDir/logos so /api/accounts/logo/:key serves it
  const svgBody = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#123456"/><circle cx="32" cy="32" r="20" fill="#abcdef"/></svg>');
  const logoKey = crypto.createHash('sha256').update('example.com').digest('hex').slice(0, 16);
  const logosDir = path.join(dropDir, 'logos');
  fs.mkdirSync(logosDir, { recursive: true });
  fs.writeFileSync(path.join(logosDir, logoKey), svgBody);
  fs.writeFileSync(path.join(logosDir, 'index.json'), JSON.stringify({ [logoKey]: { type: 'image/svg+xml', at: Date.now(), ok: true } }));

  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: dropDir, FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;

  // index.html: Brotli > Gzip, Vary, weak ETag, no-cache, 304 on If-None-Match
  const htmlBr = await rawHttpGet(`${base}/`, { 'Accept-Encoding': 'gzip, br' });
  assert.equal(htmlBr.status, 200);
  assert.equal(htmlBr.headers['content-encoding'], 'br');
  assert.equal(htmlBr.headers.vary, 'Accept-Encoding');
  assert.equal(htmlBr.headers['cache-control'], 'no-cache');
  assert.match(htmlBr.headers.etag, /^W\/"\d+-\d+"$/);
  assert.match(zlib.brotliDecompressSync(htmlBr.body).toString('utf8'), /<!doctype html>/i);

  const htmlGz = await rawHttpGet(`${base}/`, { 'Accept-Encoding': 'gzip' });
  assert.equal(htmlGz.status, 200);
  assert.equal(htmlGz.headers['content-encoding'], 'gzip');
  assert.match(zlib.gunzipSync(htmlGz.body).toString('utf8'), /<!doctype html>/i);

  const html304 = await rawHttpGet(`${base}/`, { 'Accept-Encoding': 'br', 'If-None-Match': htmlBr.headers.etag });
  assert.equal(html304.status, 304);
  assert.equal(html304.body.length, 0);

  // icon.svg (< 1024 bytes): max-age=3600, skipped compression, ETag/304
  const iconBr = await rawHttpGet(`${base}/icon.svg`, { 'Accept-Encoding': 'br' });
  assert.equal(iconBr.status, 200);
  assert.equal(iconBr.headers['content-encoding'], undefined);
  assert.equal(iconBr.headers['cache-control'], 'public, max-age=3600');
  const icon304 = await rawHttpGet(`${base}/icon.svg`, { 'If-None-Match': iconBr.headers.etag });
  assert.equal(icon304.status, 304);

  // /api/accounts/logo/:key: SVG compressed + ETag + 304
  const logoRes = await rawHttpGet(`${base}/api/accounts/logo/${logoKey}`, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(logoRes.status, 200);
  assert.equal(logoRes.headers['content-encoding'], 'br');
  assert.equal(logoRes.headers.vary, 'Accept-Encoding');
  assert.ok(logoRes.headers.etag);
  assert.deepEqual(zlib.brotliDecompressSync(logoRes.body), svgBody);
  const logo304 = await rawHttpGet(`${base}/api/accounts/logo/${logoKey}`, { 'If-None-Match': logoRes.headers.etag });
  assert.equal(logo304.status, 304);

  // Unit check: logoStore serves from in-memory cache even if disk file is removed
  const memStore = createLogoStore({ dataDir: dropDir });
  assert.deepEqual(memStore.read(logoKey), { type: 'image/svg+xml', body: svgBody });
  fs.unlinkSync(path.join(logosDir, logoKey));
  assert.deepEqual(memStore.read(logoKey), { type: 'image/svg+xml', body: svgBody });
});

test('Hub /api/fleet supports smart views, stable ETag/304 across refreshes, compression, and fresh/apps coalescing', async (t) => {
  const dir = tempDir(t);
  let statusHits = 0;
  let appsHits = 0;
  let pcCpu = 12;
  const bigProcs = Array.from({ length: 40 }, (_, i) => ({ name: `worker-${i}`, pct: 0.5 + (i % 5) }));
  const agent = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/status')) {
      statusHits += 1;
      await new Promise((r) => setTimeout(r, 40));
      res.end(JSON.stringify({
        agentVersion: 4,
        mode: 'RemoteLow',
        sys: { cpuPct: pcCpu, ramUsedGb: 10, ramTotalGb: 32, diskFreeGb: 150, diskTotalGb: 500, locked: true, topProcs: bigProcs.slice(0, 5), processes: bigProcs },
        gpu: { utilPct: 7, tempC: 42, powerW: 25, limitW: 120 },
        lumex: { appRunning: true, caddyRunning: true, gatewayRunning: true, browserListening: true, browserReady: true },
      }));
      return;
    }
    if (req.url === '/api/apps') {
      appsHits += 1;
      await new Promise((r) => setTimeout(r, 30));
      res.end(JSON.stringify({ apps: [{ id: 'C:\\Steam.lnk', name: 'Steam', process: 'steam' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    hubName: 'TestFleet',
    machines: [{ id: 'pc', type: 'remote-win', name: 'PC', tailscaleIp: '100.64.0.10', agentUrl: `http://127.0.0.1:${agent.address().port}` }],
    services: [{ id: 'pc:lumex-browser', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' }],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;

  // Wait for warm-up poll to settle, then verify concurrent ?fresh=1 requests coalesce into 1 agent poll
  await fetch(`${base}/api/fleet`);
  statusHits = 0;
  const [f1, f2, f3] = await Promise.all([
    rawHttpGet(`${base}/api/fleet?fresh=1`, { 'Accept-Encoding': 'br, gzip' }),
    rawHttpGet(`${base}/api/fleet?fresh=1`, { 'Accept-Encoding': 'gzip' }),
    rawHttpGet(`${base}/api/fleet?fresh=1`, { 'Accept-Encoding': 'identity' }),
  ]);
  assert.equal(statusHits, 1, 'concurrent ?fresh=1 requests should coalesce');
  assert.equal(f1.status, 200);
  assert.equal(f1.headers['cache-control'], 'private, no-cache');
  assert.equal(f1.headers.vary, 'Accept-Encoding');
  assert.equal(f1.headers['content-encoding'], 'br');
  assert.equal(f2.headers['content-encoding'], 'gzip');
  assert.equal(f3.headers['content-encoding'], undefined);
  assert.equal(f1.headers.etag, f2.headers.etag);
  assert.equal(f1.headers.etag, f3.headers.etag);

  const defJson = JSON.parse(zlib.brotliDecompressSync(f1.body).toString('utf8'));
  assert.equal('history' in defJson, false, 'default /api/fleet omits history');
  assert.ok(defJson.summary);
  assert.ok(Array.isArray(defJson.machines[0].pinnedProcs));
  assert.ok(Array.isArray(defJson.machines[0].topProcs));

  // ?history=1 includes history
  const withHist = await (await fetch(`${base}/api/fleet?history=1`)).json();
  assert.ok(Array.isArray(withHist.history) && withHist.history.length >= 1);

  // Stable ETag across another ?fresh=1 refresh when metrics didn't change (volatile ts excluded!)
  await new Promise((r) => setTimeout(r, 20));
  const unchanged304 = await rawHttpGet(`${base}/api/fleet?fresh=1`, { 'If-None-Match': f1.headers.etag });
  assert.equal(unchanged304.status, 304);

  // ?view=web omits summary, history, pinnedProcs, topProcs
  const webRes = await rawHttpGet(`${base}/api/fleet?view=web`, { 'Accept-Encoding': 'br' });
  const webJson = JSON.parse((webRes.headers['content-encoding'] === 'br' ? zlib.brotliDecompressSync(webRes.body) : webRes.body).toString('utf8'));
  assert.equal('summary' in webJson, false);
  assert.equal('history' in webJson, false);
  assert.equal('pinnedProcs' in webJson.machines[0], false);
  assert.equal('topProcs' in webJson.machines[0], false);
  assert.ok(webJson.prefs);
  assert.ok(Array.isArray(webJson.projects));
  assert.ok(Array.isArray(webJson.fleetServices));

  // ?view=compact returns minimal Models.swift shape only
  const compactRes = await rawHttpGet(`${base}/api/fleet?view=compact`);
  const compactJson = JSON.parse(compactRes.body.toString('utf8'));
  assert.deepEqual(Object.keys(compactJson).sort(), ['fleetServices', 'hubName', 'machines', 'ts']);
  const cm = compactJson.machines[0];
  assert.deepEqual(cm.sys, { cpuPct: 12, ramUsedGb: 10, ramTotalGb: 32, diskFreeGb: 150, diskTotalGb: 500 });
  assert.deepEqual(cm.gpu, { utilPct: 7 });
  assert.equal('pinnedProcs' in cm, false);
  assert.equal('topProcs' in cm, false);
  assert.equal('apps' in cm, false);
  const cs = compactJson.fleetServices[0];
  assert.equal(cs.id, 'pc:lumex-browser');
  assert.equal(cs.running, true);
  assert.equal('sections' in cs, false);
  assert.equal('facts' in cs, false);
  assert.equal('alert' in cs, false);

  // Metric change invalidates ETag
  pcCpu = 45;
  const changed = await rawHttpGet(`${base}/api/fleet?fresh=1`, { 'If-None-Match': f1.headers.etag });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.etag, f1.headers.etag);

  // /api/machines/pc/apps coalesces & caches for 60s, ?fresh=1 bypasses, ETag/304 works
  const [a1, a2] = await Promise.all([
    rawHttpGet(`${base}/api/machines/pc/apps`),
    rawHttpGet(`${base}/api/machines/pc/apps`),
  ]);
  assert.equal(appsHits, 1);
  assert.equal(a1.headers['cache-control'], 'private, no-cache');
  const a3 = await rawHttpGet(`${base}/api/machines/pc/apps`, { 'If-None-Match': a1.headers.etag });
  assert.equal(a3.status, 304);
  assert.equal(appsHits, 1);
  const aFresh = await rawHttpGet(`${base}/api/machines/pc/apps?fresh=1`);
  assert.equal(aFresh.status, 200);
  assert.equal(appsHits, 2);

  // /api/machines/pc/processes, /api/accounts, /api/drop support ETag/304 + private, no-cache
  const pcHeaders = { 'X-Forwarded-For': '100.64.0.10' };
  for (const endpoint of ['/api/machines/pc/processes', '/api/accounts', '/api/drop']) {
    const r1 = await rawHttpGet(`${base}${endpoint}`, pcHeaders);
    assert.equal(r1.status, 200, endpoint);
    assert.equal(r1.headers['cache-control'], 'private, no-cache', endpoint);
    assert.ok(r1.headers.etag, endpoint);
    const r2 = await rawHttpGet(`${base}${endpoint}`, { ...pcHeaders, 'If-None-Match': r1.headers.etag });
    assert.equal(r2.status, 304, endpoint);
  }
  // WebAuthn status keeps no-store and no ETag
  const waRes = await rawHttpGet(`${base}/api/drop/webauthn/status`, pcHeaders);
  assert.equal(waRes.status, 200);
  assert.equal(waRes.headers['cache-control'], 'no-store');
  assert.equal(waRes.headers.etag, undefined);
});

test('Hub /api/fleet/events pushes view-scoped ETag-diffed SSE updates', async (t) => {
  const dir = tempDir(t);
  let cpu = 10;
  const agent = http.createServer((req, res) => {
    res.end(JSON.stringify({ agentVersion: 3, mode: 'Normal', sys: { cpuPct: cpu, ramUsedGb: 8, ramTotalGb: 32, topProcs: [], processes: [] } }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());

  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'pc', type: 'remote-win', name: 'PC', agentUrl: `http://127.0.0.1:${agent.address().port}` }],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const openSse = async (query) => {
    const ctrl = new AbortController();
    t.after(() => ctrl.abort());
    const res = await fetch(`${base}/api/fleet/events${query}`, { signal: ctrl.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const events = [];
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          for (let idx = buf.indexOf('\n\n'); idx >= 0; idx = buf.indexOf('\n\n')) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (!frame.startsWith('event: fleet')) continue;
            const idLine = frame.split('\n').find((l) => l.startsWith('id: '));
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            events.push({ id: idLine?.slice(4), data: JSON.parse(dataLine.slice(6)) });
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();
    const waitFor = async (count) => {
      for (let i = 0; i < 60 && events.length < count; i += 1) await new Promise((r) => setTimeout(r, 25));
      assert.ok(events.length >= count, `expected >= ${count} SSE events, got ${events.length}`);
    };
    return { events, waitFor, close: () => ctrl.abort(), pump };
  };

  const webSse = await openSse('?view=web');
  const compactSse = await openSse('?view=compact');
  await Promise.all([webSse.waitFor(1), compactSse.waitFor(1)]);
  assert.ok(webSse.events[0].id.startsWith('W/"'));
  assert.equal('prefs' in webSse.events[0].data, true);
  assert.equal('prefs' in compactSse.events[0].data, false);
  assert.equal(compactSse.events[0].data.machines[0].sys.cpuPct, 10);

  // Updating prefs pushes to ?view=web only (compact view ETag does not change!)
  await fetch(`${base}/api/prefs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ pinnedProcesses: { pc: ['caddy'] } }),
  });
  await webSse.waitFor(2);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(webSse.events[1].data.prefs.pinnedProcesses.pc, ['caddy']);
  assert.equal(compactSse.events.length, 1);

  // Triggering a fresh poll with unchanged CPU sends NO duplicate events
  await fetch(`${base}/api/fleet?fresh=1`);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(webSse.events.length, 2);
  assert.equal(compactSse.events.length, 1);

  // Changing CPU + refreshing pushes to BOTH SSE clients
  cpu = 77;
  await fetch(`${base}/api/fleet?fresh=1`);
  await Promise.all([webSse.waitFor(3), compactSse.waitFor(2)]);
  assert.equal(webSse.events[2].data.machines[0].sys.cpuPct, 77);
  assert.equal(compactSse.events[1].data.machines[0].sys.cpuPct, 77);
});

test('Drop supports Range/206/416, ETag/304, thumbnails + cleanup, lazy sweepExpired, and SSE hash dedupe', async (t) => {
  const dir = tempDir(t);
  // Unit test: sweepExpired({ checkBlobs: false }) skips fs.existsSync in hot list/get path
  const unitStore = createDropStore({ dataDir: path.join(dir, 'unit'), targets: [{ id: 'mac', name: 'Mac', kind: 'mac' }] });
  const { Readable } = await import('node:stream');
  const fileItem = await unitStore.addFileStream(Readable.from([Buffer.from('hello-blob')]), {
    fileName: 'a.txt', mimeType: 'text/plain', target: 'all', from: 'Mac',
  });
  fs.unlinkSync(unitStore.filePathFor(fileItem.id));
  assert.equal(unitStore.list().items.length, 1, 'hot list() should not stat blobs');
  assert.equal(unitStore.sweepExpired({ checkBlobs: true }), 1, 'checkBlobs sweep removes orphaned entry');
  assert.equal(unitStore.list().items.length, 0);

  // End-to-end Hub Drop file Range, ETag/304, thumb, and SSE hash dedupe
  const configPath = path.join(dir, 'config.json');
  const dropDir = path.join(dir, 'drop');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [
      { id: 'mac', type: 'local-mac', name: 'Mac', tailscaleIp: '100.64.0.11' },
      { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: 'http://100.64.0.10:8787' },
    ],
    drop: { devices: [{ id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.12' }] },
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: dropDir, FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  const up = await fetch(`${base}/api/drop/file`, {
    method: 'POST',
    headers: { 'X-Fleet-Action': '1', 'X-Drop-Name': 'sample.bin', 'X-Drop-Target': 'all', 'Content-Type': 'application/octet-stream' },
    body: payload,
  });
  assert.equal(up.status, 201);
  const { item } = await up.json();

  // ETag, immutable Cache-Control, Accept-Ranges, 304
  const full = await rawHttpGet(`${base}/api/drop/${item.id}/file`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.etag, `"${item.id}"`);
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.headers['cache-control'], 'private, max-age=86400, immutable');
  assert.deepEqual(full.body, payload);
  assert.equal((await rawHttpGet(`${base}/api/drop/${item.id}/file`, { 'If-None-Match': full.headers.etag })).status, 304);

  // Range 206 & 416
  const part = await rawHttpGet(`${base}/api/drop/${item.id}/file`, { Range: 'bytes=5-14' });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], `bytes 5-14/${payload.length}`);
  assert.equal(part.headers['content-length'], '10');
  assert.equal(part.body.toString('utf8'), '56789abcde');

  const suffix = await rawHttpGet(`${base}/api/drop/${item.id}/file`, { Range: 'bytes=-6' });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.body.toString('utf8'), 'uvwxyz');

  const badRange = await rawHttpGet(`${base}/api/drop/${item.id}/file`, { Range: 'bytes=999-1000' });
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers['content-range'], `bytes */${payload.length}`);

  // ?thumb=1 on non-image falls back to original file seamlessly
  const fallbackThumb = await rawHttpGet(`${base}/api/drop/${item.id}/file?thumb=1`);
  assert.equal(fallbackThumb.status, 200);
  assert.equal(fallbackThumb.headers.etag, `"${item.id}"`);
  assert.deepEqual(fallbackThumb.body, payload);

  // ?thumb=1 on real raster image generates cached 640px JPEG thumbnail and deletes it with item
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
    const imgSrc = fileURLToPath(new URL('../hub/public/apple-touch-icon.png', import.meta.url));
    if (fs.existsSync(imgSrc)) {
      const imgUp = await fetch(`${base}/api/drop/file`, {
        method: 'POST',
        headers: { 'X-Fleet-Action': '1', 'X-Drop-Name': 'icon.png', 'X-Drop-Target': 'all', 'Content-Type': 'image/png' },
        body: fs.readFileSync(imgSrc),
      });
      assert.equal(imgUp.status, 201);
      const { item: imgItem } = await imgUp.json();
      const [t1, t2] = await Promise.all([
        rawHttpGet(`${base}/api/drop/${imgItem.id}/file?thumb=1`),
        rawHttpGet(`${base}/api/drop/${imgItem.id}/file?thumb=1`),
      ]);
      assert.equal(t1.status, 200);
      assert.equal(t2.status, 200);
      assert.equal(t1.headers['content-type'], 'image/jpeg');
      assert.equal(t1.headers.etag, `"${imgItem.id}-thumb"`);
      assert.equal(t1.body[0], 0xff);
      assert.equal(t1.body[1], 0xd8);
      const thumbDiskPath = path.join(dropDir, '.thumbs', `${imgItem.id}.jpg`);
      assert.equal(fs.existsSync(thumbDiskPath), true);
      assert.equal((await rawHttpGet(`${base}/api/drop/${imgItem.id}/file?thumb=1`, { 'If-None-Match': `"${imgItem.id}-thumb"` })).status, 304);
      assert.equal((await fetch(`${base}/api/drop/${imgItem.id}`, { method: 'DELETE', headers: { 'X-Fleet-Action': '1' } })).status, 200);
      assert.equal(fs.existsSync(thumbDiskPath), false, 'deleting Drop item removes its thumbnail');
    }
  }

  // /api/drop/events skips duplicate events when another device gets a private drop
  const sseCtrl = new AbortController();
  t.after(() => sseCtrl.abort());
  const sseRes = await fetch(`${base}/api/drop/events`, { headers: { 'X-Forwarded-For': '100.64.0.12' }, signal: sseCtrl.signal });
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let dropEvents = 0;
  let buf = '';
  const readLoop = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (let idx = buf.indexOf('\n\n'); idx >= 0; idx = buf.indexOf('\n\n')) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (frame.startsWith('event: drop')) dropEvents += 1;
        }
      }
    } catch { /* aborted */ }
  })();
  for (let i = 0; i < 40 && dropEvents < 1; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(dropEvents, 1);

  // Mac sends private text to PC -> iPhone's view is unchanged -> zero extra SSE frames!
  assert.equal((await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ text: 'private to pc', target: 'pc' }),
  })).status, 201);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(dropEvents, 1, 'unrelated drop should not spam iPhone SSE');

  // Mac sends text to iPhone -> iPhone gets event #2
  assert.equal((await fetch(`${base}/api/drop/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' },
    body: JSON.stringify({ text: 'for iphone', target: 'iphone' }),
  })).status, 201);
  for (let i = 0; i < 40 && dropEvents < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(dropEvents, 2);
  sseCtrl.abort();
  await readLoop;
});

test('cloud caches Keychain tokens (retrying once on 401), coalesces refreshes, memoizes views, honors gdrive 5m TTL, and caches workspace/account IDs', async (t) => {
  let clock = 1_000_000;
  let tokenReads = 0;
  let tokenValue = 'tok-1';
  let railwayLoads = 0;
  let gdriveLoads = 0;
  let rejectOldToken = false;

  const cloud = createCloud({
    dataDir: tempDir(t),
    now: () => clock,
    config: { railway: {}, gdrive: { remote: 'gdrive' } },
    providers: {
      gdrive,
      railway: {
        id: 'railway',
        name: 'Railway',
        load: async ({ token }) => {
          railwayLoads += 1;
          await new Promise((r) => setTimeout(r, 20));
          if (rejectOldToken && token === 'tok-1') {
            throw Object.assign(new Error('Token not accepted'), { authError: true, status: 401 });
          }
          return [cloudApp({ name: `api-${token}` })];
        },
      },
    },
    deps: {
      readToken: async () => { tokenReads += 1; return tokenValue; },
      rcloneAbout: async () => { gdriveLoads += 1; return { total: 1000, used: 200 }; },
      checkSite: async () => ({ ok: true, text: '10 ms' }),
    },
  });

  // Concurrent refresh coalesces per provider
  await Promise.all([cloud.refresh(), cloud.refresh()]);
  assert.equal(railwayLoads, 1);
  assert.equal(gdriveLoads, 1);
  assert.equal(tokenReads, 1);

  // services() and projects() return memoized references until state changes
  const s1 = cloud.services();
  const s2 = cloud.services();
  const p1 = cloud.projects();
  const p2 = cloud.projects();
  assert.equal(s1, s2);
  assert.equal(p1, p2);

  // Per-provider TTL: after 65s, force:false refreshes railway (60s TTL) but skips gdrive (300s TTL)
  clock += 65_000;
  await cloud.refresh({ force: false });
  assert.equal(railwayLoads, 2);
  assert.equal(gdriveLoads, 1, 'gdrive should not refresh before 5m TTL');
  assert.equal(tokenReads, 1, 'token should be served from memory cache');
  assert.notEqual(cloud.services(), s1, 'generation bump invalidates memoized services');

  // After another 240s (total 305s >= 300s), gdrive refreshes
  clock += 240_000;
  await cloud.refresh({ force: false });
  assert.equal(gdriveLoads, 2);

  // Token invalidation + single retry on 401
  rejectOldToken = true;
  tokenValue = 'tok-2';
  await cloud.refresh({ force: true });
  assert.equal(tokenReads, 2);
  assert.equal(cloud.services().find((s) => s.id === 'railway-api-tok-2')?.name, 'api-tok-2');

  // Railway workspaceIds & Cloudflare accountIds caching + invalidation on error
  let wsQueries = 0;
  let failProjects = false;
  const railwayFetch = async (_url, { body }) => {
    if (body.query.includes('apiToken')) {
      wsQueries += 1;
      return { data: { apiToken: { workspaces: [{ id: 'ws1' }] } } };
    }
    if (failProjects) throw new Error('boom');
    return { data: { projects: { edges: [] } } };
  };
  await railway.load({ token: 'rw-tok', fetchJson: railwayFetch });
  await railway.load({ token: 'rw-tok', fetchJson: railwayFetch });
  assert.equal(wsQueries, 1, 'workspaceIds should be cached');
  failProjects = true;
  await assert.rejects(() => railway.load({ token: 'rw-tok', fetchJson: railwayFetch }), /boom/);
  failProjects = false;
  await railway.load({ token: 'rw-tok', fetchJson: railwayFetch });
  assert.equal(wsQueries, 2, 'workspaceIds cache should invalidate on error');

  let accQueries = 0;
  let failScripts = false;
  const cfFetch = async (url) => {
    if (url.endsWith('/accounts')) {
      accQueries += 1;
      return { result: [{ id: 'acc1' }] };
    }
    if (failScripts) throw new Error('cf-boom');
    return { result: [] };
  };
  await cloudflare.load({ token: 'cf-tok', options: {}, fetchJson: cfFetch, githubRun: async () => null });
  await cloudflare.load({ token: 'cf-tok', options: {}, fetchJson: cfFetch, githubRun: async () => null });
  assert.equal(accQueries, 1, 'accountIds should be cached');
  failScripts = true;
  await assert.rejects(() => cloudflare.load({ token: 'cf-tok', options: {}, fetchJson: cfFetch, githubRun: async () => null }), /cf-boom/);
  failScripts = false;
  await cloudflare.load({ token: 'cf-tok', options: {}, fetchJson: cfFetch, githubRun: async () => null });
  assert.equal(accQueries, 2, 'accountIds cache should invalidate on error');
});

test('HTTP service probe cancels unread response body when extract is empty', async () => {
  let cancelled = false;
  const res = await runProbe(
    { type: 'http', url: 'http://127.0.0.1:9999/health', expectStatus: [200], required: true, extract: [] },
    {
      fetch: async () => ({
        status: 200,
        body: { cancel: async () => { cancelled = true; } },
        text: async () => { throw new Error('should not read text when extract is empty'); },
      }),
    },
  );
  assert.equal(res.ok, true);
  assert.equal(cancelled, true);
});

test('local-mac sleep action disables keep-awake and succeeds in dry-run mode', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = tempDir(t);
  const cfgPath = path.join(dir, 'config.json');
  const port = await freePort();
  fs.writeFileSync(cfgPath, JSON.stringify({
    port,
    machines: [{ id: 'mac', name: 'MacBook Air', type: 'local-mac' }],
  }));
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env,
      FLEET_PORT: String(port),
      FLEET_CONFIG: cfgPath,
      FLEET_PREFS: path.join(dir, 'prefs.json'),
      FLEET_DROP_DIR: path.join(dir, 'drop'),
      FLEET_SLEEP_DRY_RUN: '1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const headers = { 'content-type': 'application/json', 'x-fleet-action': '1' };

  const awakeRes = await fetch(`${base}/api/machines/mac/action`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'keep-awake', enabled: true }),
  });
  assert.equal(awakeRes.status, 200);
  assert.equal((await awakeRes.json()).keepAwake, true);

  const sleepRes = await fetch(`${base}/api/machines/mac/action`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'sleep' }),
  });
  assert.equal(sleepRes.status, 200);
  const body = await sleepRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.sleeping, true);
  assert.equal(body.keepAwake, false);
  assert.match(body.message, /sleep/i);
});

test('Tailscale adapter lists devices and only alerts on real problems', async () => {
  const inDays = (n) => new Date(Date.now() + n * 86_400_000).toISOString();
  const node = (name, extra = {}) => ({
    HostName: name, DNSName: `${name}.example.ts.net.`, TailscaleIPs: ['100.64.0.1'], OS: 'macOS',
    Online: true, LastSeen: '0001-01-01T00:00:00Z', KeyExpiry: inDays(100), ...extra,
  });
  const probe = async (status, ok = true) => {
    const registry = createServiceRegistry({
      config: {
        machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }],
        services: [{ id: 'tailscale', name: 'Tailscale', machineId: 'mac', icon: 'tailscale', category: 'network', adapter: 'tailscale' }],
      },
      run: async () => ({ ok, stdout: typeof status === 'string' ? status : JSON.stringify(status) }),
    });
    return (await registry.collectServices([{ id: 'mac', name: 'Mac', online: true }]))[0];
  };
  const up = (peers = {}, extra = {}) => ({ BackendState: 'Running', Health: [], Self: node('hub'), Peer: peers, ...extra });

  // A sleeping device is normal
  const ok = await probe(up({ a: node('pc', { Online: false, LastSeen: inDays(-3) }), b: node('phone', { KeyExpiry: undefined }) }));
  assert.equal(ok.running, true);
  assert.equal(ok.degraded, false);
  assert.equal(ok.alert, null);
  assert.equal(ok.statusText, 'Connected');
  assert.deepEqual([ok.icon, ok.category], ['tailscale', 'network']);
  assert.throws(() => validateServicesConfig([{ id: 'x', name: 'X', machineId: 'mac', adapter: 'tailscale', category: 'nope' }]), /category/);
  assert.equal(ok.facts[0].value, '2 of 3');
  assert.equal(ok.facts.length, 2);
  assert.deepEqual(ok.sections[0].rows.map((r) => [r.label, r.value]), [['hub', 'Online'], ['phone', 'Online'], ['pc', 'Offline']]);
  assert.match(ok.sections[0].rows[2].sub, /^100\.64\.0\.1 · Last seen 3 days ago$/);
  assert.deepEqual([ok.startAction, ok.stopAction, ok.actions], [null, null, []]);

  const expiring = await probe(up({ a: node('pc', { KeyExpiry: inDays(5) }), b: node('old', { KeyExpiry: inDays(-1) }) }));
  assert.equal(expiring.running, true);
  assert.match(expiring.alert.text, /Expired: old\. Expires soon: pc\./);
  assert.equal(expiring.alert.tone, 'warn');

  assert.equal((await probe(up({}, { Health: ['DNS is broken.'] }))).alert.text, 'DNS is broken.');

  for (const [status, text, runOk] of [
    [{ BackendState: 'Stopped', Self: node('hub') }, 'Disconnected'],
    [{ BackendState: 'NeedsLogin' }, 'Logged out'],
    [up({}, { Self: node('hub', { Online: false }) }), 'No connection'],
    ['not json', 'Not responding'],
    ['', 'Not responding', false],
  ]) {
    const down = await probe(status, runOk);
    assert.equal(down.running, false);
    assert.equal(down.statusText, text);
    assert.ok(down.alert);
  }
});

test('Tailscale rows offer Drop, copy and ping, and only tailnet devices can be pinged', async () => {
  const status = {
    BackendState: 'Running', Health: [],
    Self: { DNSName: 'hub.x.ts.net.', TailscaleIPs: ['100.64.0.1'], Online: true },
    Peer: {
      a: { DNSName: 'phone.x.ts.net.', TailscaleIPs: ['100.64.0.2'], Online: true },
      b: { DNSName: 'pc.x.ts.net.', TailscaleIPs: ['100.64.0.3'], Online: false },
    },
  };
  let ping = '';
  const calls = [];
  const registry = createServiceRegistry({
    config: {
      machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }],
      services: [{ id: 'tailscale', name: 'Tailscale', machineId: 'mac', adapter: 'tailscale' }],
    },
    dropDeviceFor: (ips) => (ips.includes('100.64.0.2') ? 'iphone' : null),
    run: async (_bin, args) => {
      calls.push(args);
      // Exits with an error when no direct path was found, even though the device answered.
      return args[0] === 'ping' ? { ok: false, stdout: ping } : { ok: true, stdout: JSON.stringify(status) };
    },
  });
  status.Peer.c = { DNSName: 'pc-rex.x.ts.net.', TailscaleIPs: ['100.64.0.4'], Online: true };
  const [svc] = await registry.collectServices([{ id: 'mac', name: 'Mac', online: true }]);
  // Rex devices get a closed group of their own and don't count as online
  assert.equal(svc.facts[0].value, '2 of 3');
  const [, rex] = svc.sections;
  assert.deepEqual([rex.title, rex.collapsed, rex.summary, rex.rows.map((r) => r.label)], ['Rex', true, '1 of 1 online', ['pc-rex']]);
  const [hub, phone, pc] = svc.sections[0].rows;
  assert.deepEqual(hub.actions.map((a) => a.icon), ['copy']);
  assert.deepEqual(pc.actions.map((a) => a.icon), ['copy']);
  assert.deepEqual(phone.actions, [
    { icon: 'send', label: 'Send with Drop', dropTo: 'iphone' },
    { icon: 'copy', label: 'Copy address', copyText: 'phone.x.ts.net' },
    { icon: 'pulse', label: 'Test connection', action: 'service:tailscale:ping-100.64.0.2' },
  ]);

  const act = async (action) => {
    const { spec, op } = registry.parseServiceAction('mac', action);
    return registry.executeServiceAction(spec, op);
  };
  ping = 'pong from phone (100.64.0.2) via DERP(hel) in 45ms\npong from phone (100.64.0.2) via 192.168.1.5:41641 in 9ms\n';
  assert.match((await act(phone.actions[2].action)).data.message, /^phone answered in 9 ms, with a direct/);
  ping = 'pong from phone (100.64.0.2) via DERP(hel) in 45ms\ndirect connection not established\n';
  assert.match((await act(phone.actions[2].action)).data.message, /45 ms, through a relay/);
  ping = '';
  assert.equal((await act(phone.actions[2].action)).status, 504);

  const pings = calls.filter((a) => a[0] === 'ping').length;
  assert.equal((await act('service:tailscale:ping-8.8.8.8')).status, 404);
  assert.equal((await act('service:tailscale:ping---help')).status, 404);
  assert.equal((await act('service:tailscale:down')).status, 400);
  assert.equal(calls.filter((a) => a[0] === 'ping').length, pings);
});

test('Tailscale login reminders go out once per expiry, in the daytime, and survive a restart', async (t) => {
  const dataDir = tempDir(t);
  const noon = new Date(2027, 4, 20, 12);
  const device = (name, days) => ({ suggestedName: name, dnsName: `${name}.x.ts.net`, keyExpiry: new Date(noon.getTime() + days * 86_400_000).toISOString() });
  const devices = [device('pc', 9), device('phone', 30), { suggestedName: 'nas', dnsName: 'nas.x.ts.net', keyExpiry: null }];
  const messages = [];
  const send = (sent) => async (m) => { messages.push(m); return { sent }; };
  const reminders = createLoginReminders({ dataDir });
  assert.equal(await reminders.send(send(1), devices, new Date(2027, 4, 20, 3)), 0); // at night
  assert.equal(await reminders.send(send(0), devices, noon), 0); // nobody got it
  assert.equal(await reminders.send(send(1), devices, noon), 1);
  assert.equal(messages[1].title, 'Tailscale login: pc expires 29 May 2027');
  assert.equal(await createLoginReminders({ dataDir }).send(send(1), devices, noon), 0);
  // Logging in again gives a new date, which gets its own reminder.
  assert.equal(await reminders.send(send(1), [device('pc', 10)], noon), 1);
  assert.equal(messages.length, 3);
});

test('terminal-live: exceedsMaxLines counts newlines without allocation and unchanged frames skip redundant broadcasts', async () => {
  assert.equal(exceedsMaxLines('', 5), false);
  assert.equal(exceedsMaxLines('a\nb\nc\nd\ne', 5), false);   // 4 newlines -> 5 lines (not > 5)
  assert.equal(exceedsMaxLines('a\nb\nc\nd\ne\nf', 5), true); // 5 newlines -> 6 lines (> 5)
  assert.equal(exceedsMaxLines('\n'.repeat(1200), 1200), true);
  assert.equal(exceedsMaxLines('\n'.repeat(1199), 1200), false);

  let screenContent = 'hello\nworld\x1b[2;6H';
  let formatCalls = 0;
  const live = createLiveTerminals({
    find: async () => 'sess-1',
    remove: async () => {},
    call: async (_m, _s, method) => {
      if (method === 'size') return { columns: 80, rows: 24 };
      if (method === 'format') {
        formatCalls += 1;
        return { content: screenContent };
      }
      return {};
    },
  });

  const makeRes = () => {
    const chunks = [];
    const handlers = {};
    return {
      chunks,
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      writeHead() {},
      write(s) { chunks.push(s); },
      end(s) { if (s) chunks.push(s); this.writableEnded = true; handlers.close?.(); },
      destroy() { this.destroyed = true; handlers.close?.(); },
      on(ev, fn) { handlers[ev] = fn; },
    };
  };

  try {
    const machine = { id: 'mac' };
    const res1 = makeRes();
    assert.equal(await live.watch(machine, {}, res1), true);
    await new Promise((r) => setTimeout(r, 120));
    const events1 = () => res1.chunks.filter((c) => c.startsWith('event: screen'));
    assert.equal(events1().length, 1);
    assert.ok(formatCalls >= 2, 'multiple ticks should have polled format');

    // A second viewer joining during unchanged frames still receives the initial full screen.
    const res2 = makeRes();
    assert.equal(await live.watch(machine, {}, res2), true);
    await new Promise((r) => setTimeout(r, 80));
    const events2 = () => res2.chunks.filter((c) => c.startsWith('event: screen'));
    assert.equal(events2().length, 1);
    assert.equal(events1().length, 1);

    // Changing content emits a delta to both viewers.
    screenContent = 'hello\nupdated\x1b[2;8H';
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(events1().length, 2);
    assert.equal(events2().length, 2);
  } finally {
    live.close();
  }
});

test('terminal-live: fresh watch flushes headers, resets stale connections, and handles session replacement', async () => {
  let activeSession = 'sess-1';
  let screenContent = 'first\x1b[1;6H';
  let resets = 0;
  let flushed = 0;
  let failOnce = true;

  const live = createLiveTerminals({
    find: async () => activeSession,
    remove: async () => {},
    reset: () => { resets += 1; },
    call: async (_m, sessionId, method) => {
      if (sessionId !== activeSession) throw new Error('unknown session');
      if (method === 'size') return { columns: 80, rows: 24 };
      if (method === 'format') {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient read error');
        }
        return { content: screenContent };
      }
      return {};
    },
  });

  const makeRes = () => {
    const chunks = [];
    const handlers = {};
    return {
      chunks,
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      writeHead() {},
      flushHeaders() { flushed += 1; },
      write(s) { chunks.push(s); },
      end(s) { if (s) chunks.push(s); this.writableEnded = true; handlers.close?.(); },
      destroy() { this.destroyed = true; handlers.close?.(); },
      on(ev, fn) { handlers[ev] = fn; },
    };
  };
  const until = async (fn) => {
    for (let i = 0; i < 200 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 15));
    assert.ok(fn());
  };

  try {
    const machine = { id: 'pc' };
    const res1 = makeRes();
    assert.equal(await live.watch(machine, {}, res1), true);
    assert.equal(flushed, 1);
    await until(() => res1.chunks.some((c) => c.startsWith('event: screen')));

    // Fresh watch on the same session resets cached connection and sends a fresh full screen.
    const res2 = makeRes();
    assert.equal(await live.watch(machine, {}, res2, { fresh: true }), true);
    assert.equal(resets, 1);
    assert.equal(flushed, 2);
    await until(() => res2.chunks.some((c) => c.startsWith('event: screen')));

    // Fresh watch when Rex replaced the session ends the old stream and attaches to the new one.
    activeSession = 'sess-2';
    screenContent = 'second\x1b[1;7H';
    const res3 = makeRes();
    assert.equal(await live.watch(machine, {}, res3, { fresh: true }), true);
    assert.equal(resets, 2);
    assert.ok(res1.chunks.some((c) => c.startsWith('event: ended')));
    await until(() => res3.chunks.some((c) => c.includes('second')));
  } finally {
    live.close();
  }
});

test('terminal-live: auto-removes dead sessions without a terminal block and restarts cleanly', async () => {
  let activeSession = 'session:11111111-1111-4111-8111-111111111111';
  const removed = [];
  let resets = 0;
  let opened = 0;

  const live = createLiveTerminals({
    find: async () => activeSession,
    remove: async (_m, id) => { removed.push(id); if (activeSession === id) activeSession = null; },
    reset: () => { resets += 1; },
    open: async () => {
      opened += 1;
      activeSession = 'session:22222222-2222-4222-8222-222222222222';
      return `rex://session/${activeSession}`;
    },
    call: async (_m, sessionId, method) => {
      if (sessionId === 'session:11111111-1111-4111-8111-111111111111') {
        throw new Error('The session has no terminal.');
      }
      if (method === 'size') return { columns: 80, rows: 24 };
      if (method === 'format') return { content: 'fresh shell\x1b[1;12H' };
      return {};
    },
  });

  const makeRes = () => {
    const chunks = [];
    const handlers = {};
    return {
      chunks,
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      writeHead() {},
      flushHeaders() {},
      write(s) { chunks.push(s); },
      end(s) { if (s) chunks.push(s); this.writableEnded = true; handlers.close?.(); },
      destroy() { this.destroyed = true; handlers.close?.(); },
      on(ev, fn) { handlers[ev] = fn; },
    };
  };
  const until = async (fn) => {
    for (let i = 0; i < 200 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 15));
    assert.ok(fn());
  };

  try {
    const machine = { id: 'pc' };
    // Watching a dead session auto-removes it and ends the stream.
    const res1 = makeRes();
    assert.equal(await live.watch(machine, {}, res1), true);
    await until(() => res1.chunks.some((c) => c.startsWith('event: ended')));
    assert.deepEqual(removed, ['session:11111111-1111-4111-8111-111111111111']);
    assert.equal(activeSession, null);

    // Restarting creates a fresh session and coalesces concurrent calls.
    const [u1, u2] = await Promise.all([live.restart(machine), live.restart(machine)]);
    assert.equal(u1, 'rex://session/session:22222222-2222-4222-8222-222222222222');
    assert.equal(u2, u1);
    assert.equal(opened, 1);

    // Watch the newly restarted session, then restart again while active.
    const res2 = makeRes();
    assert.equal(await live.watch(machine, {}, res2), true);
    await until(() => res2.chunks.some((c) => c.includes('fresh shell')));

    const u3 = await live.restart(machine);
    assert.equal(u3, 'rex://session/session:22222222-2222-4222-8222-222222222222');
    assert.ok(res2.chunks.some((c) => c.includes('The terminal restarted.')));
    assert.deepEqual(removed, [
      'session:11111111-1111-4111-8111-111111111111',
      'session:22222222-2222-4222-8222-222222222222',
    ]);
    assert.ok(resets >= 3);
  } finally {
    live.close();
  }
});

test('drop store memoizes targets, tracks nextExpiryAt accurately, and computes scoped list stats in one pass', (t) => {
  const dataDir = tempDir(t);
  const store = createDropStore({
    dataDir,
    targets: [
      { id: 'mac', name: 'Mac', kind: 'mac', tailscaleIp: '100.64.0.1' },
      { id: 'iphone', name: 'iPhone', kind: 'phone', tailscaleIp: '100.64.0.2' },
    ],
  });
  t.after(() => store.clearAllSecretTimers());

  // Memoized targets reference
  const t1 = store.getTargets();
  const t2 = store.getTargets();
  assert.equal(t1, t2);
  store.upsertDevice({ id: 'ipad', name: 'iPad', kind: 'tablet', tailscaleIp: '100.64.0.3' });
  const t3 = store.getTargets();
  assert.notEqual(t3, t1);
  assert.equal(t3.some((d) => d.id === 'ipad'), true);
  assert.equal(store.removeDevice('ipad'), true);
  const t4 = store.getTargets();
  assert.notEqual(t4, t3);
  assert.equal(t4.some((d) => d.id === 'ipad'), false);

  // Expiry tracking with nextExpiryAt
  const base = 1_700_000_000_000;
  const shortItem = store.addText({ text: 'short', target: 'iphone', fromDeviceId: 'mac', ttlMs: 1000, now: base });
  const longItem = store.addText({ text: 'long', target: 'all', fromDeviceId: 'iphone', ttlMs: 5000, now: base });
  const pinnedItem = store.addText({ text: 'pinned', target: 'mac', fromDeviceId: 'iphone', ttlMs: 1000, now: base });
  store.extend(pinnedItem.id, { pinned: true }, base);
  store.addSecret({ text: 's3cr3t', target: 'iphone', fromDeviceId: 'mac', ttlMs: 2000, now: base });

  // Single-pass scoped list stats (secrets excluded from totalBytes)
  const iphoneView = store.list({ viewerDeviceId: 'iphone', now: base + 500 });
  assert.equal(iphoneView.stats.count, 2); // shortItem + secret
  assert.equal(iphoneView.stats.sentCount, 2); // longItem + pinnedItem
  assert.equal(iphoneView.stats.totalBytes, shortItem.size + longItem.size + pinnedItem.size);

  // Before earliest expiry -> O(1) no-op
  assert.equal(store.sweepExpired(base + 999), 0);
  // At first item expiry -> removes shortItem only
  assert.equal(store.sweepExpired(base + 1000), 1);
  assert.equal(store.get(shortItem.id, base + 1000), null);
  assert.ok(store.get(longItem.id, base + 1000));
  // At secret expiry -> removes secret only
  assert.equal(store.sweepExpired(base + 2000), 1);
  // Before longItem expiry -> 0
  assert.equal(store.sweepExpired(base + 4999), 0);
  // At longItem expiry -> removes longItem; pinnedItem survives
  assert.equal(store.sweepExpired(base + 5000), 1);
  assert.ok(store.get(pinnedItem.id, base + 999_999));
});

test('screen-proxy caches added static assets with ETag and 304 Not Modified', async (t) => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head></head><body>ok</body></html>');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());

  const proxyPort = await freePort();
  const origin = `https://hub.ts.net:${proxyPort}`;
  const proxy = createScreenProxy({
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    origin,
    devices: ['100.64.0.2'],
    name: 'PC',
  });
  await new Promise((r) => proxy.listen(proxyPort, '127.0.0.1', r));
  t.after(() => proxy.close());

  const reqHeaders = { Host: `hub.ts.net:${proxyPort}`, 'X-Forwarded-For': '100.64.0.2' };
  const first = await rawHttpGet(`http://127.0.0.1:${proxyPort}/__fleet/phone.js`, reqHeaders);
  assert.equal(first.status, 200);
  const etag = first.headers.etag;
  assert.ok(etag);
  assert.equal(Number(first.headers['content-length']), first.body.length);
  assert.ok(first.body.length > 0);

  const second = await rawHttpGet(`http://127.0.0.1:${proxyPort}/__fleet/phone.js`, {
    ...reqHeaders,
    'If-None-Match': etag,
  });
  assert.equal(second.status, 304);
  assert.equal(second.headers.etag, etag);
  assert.equal(second.body.length, 0);
});

test('logos store compresses SVG logos lazily and skips compression for raster images', async (t) => {
  const dataDir = tempDir(t);
  const svgBody = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="10" height="10"/>'.repeat(20)}</svg>`);
  const pngBody = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32)]);
  const store = createLogoStore({
    dataDir,
    find: async (host) => (host === 'svg.example'
      ? { type: 'image/svg+xml', body: svgBody }
      : { type: 'image/png', body: pngBody }),
  });

  store.keyFor({ url: 'https://svg.example' });
  store.keyFor({ url: 'https://png.example' });
  for (let i = 0; i < 40 && store.isLoading(); i += 1) await new Promise((r) => setTimeout(r, 15));

  const svgKey = store.keyFor({ url: 'https://svg.example' });
  const pngKey = store.keyFor({ url: 'https://png.example' });
  assert.ok(svgKey && pngKey);

  const svgMeta = store.readMeta(svgKey);
  assert.deepEqual(zlib.gunzipSync(svgMeta.gzip), svgBody);
  assert.deepEqual(zlib.brotliDecompressSync(svgMeta.br), svgBody);

  const pngMeta = store.readMeta(pngKey);
  assert.equal(pngMeta.gzip, null);
  assert.equal(pngMeta.br, null);
});

test('Tailscale adapter caches status for 15s and deduplicates concurrent probes', async () => {
  const status = {
    BackendState: 'Running',
    Health: [],
    Self: { DNSName: 'hub.x.ts.net.', TailscaleIPs: ['100.64.0.1'], Online: true },
    Peer: { a: { DNSName: 'phone.x.ts.net.', TailscaleIPs: ['100.64.0.2'], Online: true } },
  };
  let statusCalls = 0;
  const registry = createServiceRegistry({
    config: {
      machines: [{ id: 'mac', type: 'local-mac', name: 'Mac' }],
      services: [{ id: 'tailscale', name: 'Tailscale', machineId: 'mac', adapter: 'tailscale' }],
    },
    run: async (_bin, args) => {
      if (args[0] === 'status') {
        statusCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, stdout: JSON.stringify(status) };
      }
      return { ok: false, stdout: 'pong from phone (100.64.0.2) via 192.168.1.5:41641 in 5ms\n' };
    },
  });

  // Concurrent probes deduplicate into one `tailscale status --json` call.
  await Promise.all([
    registry.collectServices([{ id: 'mac', name: 'Mac', online: true }]),
    registry.collectServices([{ id: 'mac', name: 'Mac', online: true }]),
  ]);
  assert.equal(statusCalls, 1);

  // Subsequent probe and ping action reuse the 15s cached status.
  await registry.collectServices([{ id: 'mac', name: 'Mac', online: true }]);
  const { spec, op } = registry.parseServiceAction('mac', 'service:tailscale:ping-100.64.0.2');
  const res = await registry.executeServiceAction(spec, op);
  assert.equal(res.status, 200);
  assert.equal(statusCalls, 1);
});

test('Hub skips compressing small static files, lazily compresses large ones, and refreshes remote state on online flip', async (t) => {
  let agentOnline = true;
  const agent = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/status')) {
      if (!agentOnline) {
        res.writeHead(500);
        return res.end('down');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        agentVersion: 4,
        hostname: 'PC',
        mode: 'Normal',
        est: { totalWallW: 40 },
        sys: { cpuPct: 10, ramUsedGb: 8, ramTotalGb: 32, diskFreeGb: 100, diskTotalGb: 500, services: {} },
        lumex: { appRunning: false, caddyRunning: false, gatewayRunning: false, browserListening: false, browserReady: false },
      }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => agent.listen(0, '127.0.0.1', r));
  t.after(() => agent.close());

  const dir = tempDir(t);
  const cfgPath = path.join(dir, 'config.json');
  const port = await freePort();
  fs.writeFileSync(cfgPath, JSON.stringify({
    port,
    machines: [
      { id: 'pc', name: 'PC', type: 'remote-win', agentUrl: `http://127.0.0.1:${agent.address().port}` },
    ],
  }));
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: {
      ...process.env,
      FLEET_PORT: String(port),
      FLEET_CONFIG: cfgPath,
      FLEET_PREFS: path.join(dir, 'prefs.json'),
      FLEET_DROP_DIR: path.join(dir, 'drop'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const rawGet = (reqPath, headers = {}) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${reqPath}`, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });

  // Small file (< 1024 bytes): never compressed even when client accepts br/gzip.
  const manifest = await rawGet('/manifest.json', { 'accept-encoding': 'br, gzip' });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers['content-encoding'], undefined);

  // Large file (> 1024 bytes): lazily compressed on demand for gzip and br, plus 304.
  const idxGzip = await rawGet('/', { 'accept-encoding': 'gzip' });
  assert.equal(idxGzip.status, 200);
  assert.equal(idxGzip.headers['content-encoding'], 'gzip');
  assert.match(zlib.gunzipSync(idxGzip.body).toString('utf8'), /<!DOCTYPE html>/i);

  const idxBr = await rawGet('/', { 'accept-encoding': 'br' });
  assert.equal(idxBr.status, 200);
  assert.equal(idxBr.headers['content-encoding'], 'br');
  assert.match(zlib.brotliDecompressSync(idxBr.body).toString('utf8'), /<!DOCTYPE html>/i);

  const idx304 = await rawGet('/', { 'if-none-match': idxGzip.headers.etag });
  assert.equal(idx304.status, 304);

  // Remote machine online -> offline -> online transition + fresh poll works cleanly.
  const f1 = await (await fetch(`http://127.0.0.1:${port}/api/fleet?fresh=1`)).json();
  assert.equal(f1.machines[0].online, true);
  assert.equal(typeof f1.machines[0].sshReachable, 'boolean');

  agentOnline = false;
  const f2 = await (await fetch(`http://127.0.0.1:${port}/api/fleet?fresh=1`)).json();
  assert.equal(f2.machines[0].online, false);

  agentOnline = true;
  const f3 = await (await fetch(`http://127.0.0.1:${port}/api/fleet?fresh=1`)).json();
  assert.equal(f3.machines[0].online, true);
});

const WSL_STATUS = [
  'os\tUbuntu 24.04.5 LTS',
  'uptime\t257.31',
  'MemTotal:\t20481024',
  'MemAvailable:\t19484672',
  'cpu\t1000\t900',
  'disk\t7235174',
  'failed\tnginx.service',
  'listen\tLISTEN 0 1000 10.255.255.254:53 0.0.0.0:*',
  'listen\tLISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=142,fd=15))',
  'listen\tLISTEN 0 511 *:5173 *:* users:(("MainThread",pid=900,fd=28))',
  'listen\tLISTEN 0 4096 127.0.0.1:36993 0.0.0.0:* users:(("cloudflared",pid=828,fd=4))',
  'listen\tLISTEN 0 4096 [::1]:36993 [::]:* users:(("cloudflared",pid=828,fd=5))',
  'listen\tLISTEN 0 4096 0.0.0.0:8080 0.0.0.0:* users:(("docker-proxy",pid=950,fd=7))',
  'proc\t142\t/usr/lib/systemd/systemd-resolved\t/',
  'proc\t828\t/opt/cloudflared (deleted)\t/home/user',
  'proc\t900\t/usr/bin/node\t/home/user/code/webapp',
  'proc\t950\t/usr/bin/docker-proxy\t/',
  'docker\trunning',
  'container\tweb-1\tnginx:alpine\trunning\tUp 3 hours (healthy)\t0.0.0.0:8080->80/tcp, [::]:8080->80/tcp\tshop',
  'container\tdb-1\tpostgres:17\texited\tExited (0) 2 days ago\t\tshop',
  'image\tnginx:alpine\t52.5MB',
  'end',
].join('\n');

test('agent WSL: names servers after their project and leaves out DNS and Docker\'s own ports', () => {
  const { details } = wsl.parseStatus(WSL_STATUS);
  assert.deepEqual(details.servers, [
    { port: 5173, program: 'node', project: 'webapp', local: false },
    { port: 36993, program: 'cloudflared', project: null, local: true },
  ]);
  assert.deepEqual(details.docker.containers.map((c) => [c.name, c.state, c.ports, c.project]), [
    ['web-1', 'running', [{ port: 8080, local: false }], 'shop'],
    ['db-1', 'exited', [], 'shop'],
  ]);
  assert.deepEqual(details.failedUnits, ['nginx.service']);
  assert.equal(details.ramTotalGb, 19.5);
  assert.equal(wsl.parseStatus(WSL_STATUS.replace(/\nend$/, '')), null, 'cut short');
  assert.deepEqual(wsl.parsePublishedPorts('127.0.0.1:9000-9001->9000-9001/tcp, 5432/tcp, 0.0.0.0:53->53/udp'), [
    { port: 9000, local: true }, { port: 9001, local: true },
  ]);
});

test('agent WSL: never enters a stopped distro, and shares one check', async () => {
  const calls = [];
  let running = false;
  let status = WSL_STATUS;
  const monitor = wsl.createWslMonitor({
    readScript: async () => 'echo one\r\necho two\r\n',
    exec: async (args, { input } = {}) => {
      calls.push(args.join(' '));
      if (args[1] === '-v') return { ok: true, stdout: '  NAME            STATE     VERSION\r\n* Ubuntu-24.04    Stoppad   2\r\n  other  Stoppad  2\r\n' };
      if (args[1] === '--running') return { ok: running, stdout: running ? 'Ubuntu-24.04\r\n' : 'Det finns inga distributioner.\r\n' };
      assert.equal(input, 'echo one\necho two\n');
      return { ok: true, stdout: status };
    },
  });
  assert.equal(monitor.current(), null);
  assert.deepEqual(await monitor.refresh(), { distro: 'Ubuntu-24.04', running: false });
  assert.deepEqual(calls, ['-l -v', '-l --running -q']);

  running = true;
  assert.equal((await monitor.refresh()).cpuPct, null);
  status = WSL_STATUS.replace('cpu\t1000\t900', 'cpu\t1200\t1050');
  assert.equal((await monitor.refresh()).cpuPct, 25);
  status = '';
  assert.match((await monitor.refresh()).error, /didn't answer/);
});

test('agent WSL: starts a stopped distro, and only controls containers in the list', async () => {
  const docker = [];
  const held = [];
  let running = false;
  const monitor = wsl.createWslMonitor({
    startTimeoutMs: 100,
    readScript: async () => '',
    hold: (distro) => { held.push(distro); running = distro !== 'stuck'; },
    exec: async (args) => {
      if (args[1] === '-v') return { ok: true, stdout: '* Ubuntu-24.04 Stopped 2\n' };
      if (args[1] === '--running') return { ok: true, stdout: running ? 'Ubuntu-24.04\n' : '' };
      if (args.includes('docker')) {
        docker.push(args.slice(-2));
        return args.at(-1) === 'db-1' ? { ok: false, stdout: '', stderr: 'port is already allocated\nmore' } : { ok: true, stdout: '' };
      }
      return { ok: true, stdout: WSL_STATUS };
    },
  });
  assert.equal((await monitor.container('web-1', 'stop')).ok, false); // WSL is stopped
  assert.deepEqual(await monitor.start(), { ok: true, message: 'WSL is running.' });
  assert.match((await monitor.start()).message, /already/);
  assert.deepEqual(held, ['Ubuntu-24.04']);

  assert.deepEqual(await monitor.container('web-1', 'stop'), { ok: true, message: 'Stopped web-1.' });
  assert.deepEqual(await monitor.container('db-1', 'start'), { ok: false, error: 'port is already allocated' });
  assert.equal((await monitor.container('--all', 'stop')).ok, false);
  assert.equal((await monitor.container('web-1', 'rm')).ok, false);
  assert.deepEqual(docker, [['stop', 'web-1'], ['start', 'db-1']]);
});

test('Hub API passes WSL state and actions to the agent', async (t) => {
  const dir = tempDir(t);
  const received = [];
  const agent = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url !== '/api/wsl') return res.end(JSON.stringify({ agentVersion: 5, mode: 'Normal', wsl: { distro: 'Ubuntu', running: false } }));
    received.push(JSON.parse(raw));
    if (received.length > 1) res.writeHead(409);
    res.end(JSON.stringify(received.length > 1 ? { ok: false, error: 'That container is gone.' } : { ok: true, message: 'WSL is running.' }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => agent.close());
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    machines: [{ id: 'pc', type: 'remote-win', name: 'PC', dnsName: 'pc.example.ts.net', agentUrl: `http://127.0.0.1:${agent.address().port}` }],
  }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');

  const base = `http://127.0.0.1:${port}`;
  const act = (body, headers = { 'X-Fleet-Action': '1' }) => fetch(`${base}/api/machines/pc/action`, { method: 'POST', headers, body: JSON.stringify(body) });
  const fleet = await (await fetch(`${base}/api/fleet?view=web`)).json();
  assert.deepEqual(fleet.machines[0].wsl, { distro: 'Ubuntu', running: false, host: 'pc.example.ts.net' });
  assert.equal((await act({ action: 'wsl-start' }, {})).status, 403);
  assert.equal((await act({ action: 'wsl-start' })).status, 200);
  const gone = await act({ action: 'wsl-container', container: 'web-1', op: 'stop' });
  assert.equal(gone.status, 409);
  assert.match((await gone.json()).error, /gone/);
  assert.deepEqual(received, [{ action: 'start' }, { container: 'web-1', action: 'stop' }]);
});

test('Lumex offers who can connect as a choice, asks before making it public, and passes the change on', async () => {
  const spec = { id: 'pc:lumex-browser', name: 'Lumex' };
  const probe = async (lumex, online = true) => sanitizeServiceOutput(await lumexAdapter.probe(spec, {
    machine: { id: 'pc', name: 'PC', online, lumex: { appRunning: true, browserReady: true, ...lumex } },
  })).choice;

  const choice = await probe({ accessMode: 'tailscale' });
  assert.equal(choice.value, 'tailscale');
  assert.deepEqual(choice.options.map((o) => [o.id, o.icon, o.confirm, o.action]), [
    ['tailscale', 'tailscale', false, 'service:pc:lumex-browser:access-tailscale'],
    ['public', 'globe', true, 'service:pc:lumex-browser:access-public'],
  ]);
  assert.equal((await probe({ accessMode: 'public' })).value, 'public');
  for (const accessMode of [undefined, null, 'open']) assert.equal(await probe({ accessMode }), null);
  assert.equal(await probe({ accessMode: 'public', appRunning: false }), null, 'only a running Lumex can change it');
  assert.equal(await probe({ accessMode: 'public' }, false), null);

  const [option] = choice.options;
  for (const bad of [
    null, {}, { ...choice, label: '' }, { ...choice, value: 'other' }, { ...choice, options: [option] },
    { ...choice, options: [option, { ...choice.options[1], icon: 'nope' }] }, { ...choice, options: [option, { id: 'public', icon: 'globe', label: 'Public' }] },
  ]) assert.equal(sanitizeServiceOutput({ id: 'x', choice: bad }).choice, null);

  const sent = [];
  const ctx = (reply) => ({
    machineCfg: { agentUrl: 'http://pc:8787/' },
    invalidateCache() {},
    fetchJson: async (url, opts) => { sent.push([url, opts.body]); return reply; },
  });
  assert.equal((await lumexAdapter.action(spec, 'access-public', ctx({ ok: true, data: { ok: true } }))).status, 200);
  assert.deepEqual(sent, [['http://pc:8787/api/lumex', { action: 'set-access', mode: 'public' }]]);
  const failed = await lumexAdapter.action(spec, 'access-tailscale', ctx({ ok: false, status: 500, data: { error: 'Start Lumex first.' } }));
  assert.deepEqual(failed, { status: 500, data: { error: 'Start Lumex first.' } });
});

test('PC agent reads the Lumex access mode and confirms a change before reporting it', async (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'key.txt');
  fs.writeFileSync(keyFile, '\uFEFFsecret\r\n');
  let health = { ok: true, accessMode: 'public' };
  const gateway = http.createServer((req, res) => {
    const ok = req.url === '/health' && req.headers['x-lumex-management-key'] === 'secret';
    res.writeHead(ok ? 200 : 403).end(JSON.stringify(ok ? health : { ok: false }));
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => gateway.close());
  const { port } = gateway.address();
  assert.equal(await lumexAccess.readAccessMode({ port, keyFile }), 'public');
  health = { ok: true }; // a gateway from before access modes
  assert.equal(await lumexAccess.readAccessMode({ port, keyFile }), null);
  assert.equal(await lumexAccess.readAccessMode({ port, keyFile: path.join(dir, 'missing') }), null);

  const change = (mode, { ip, obeys = true, now = 'public' }) => {
    const asked = [];
    return lumexAccess.setAccessMode(mode, {
      host: 'lumex.example.com', wait: 1, tries: 3,
      readMode: async () => now,
      resolveHost: async () => ip,
      askLumex: (value) => { asked.push(value); if (obeys) now = value; },
    }).then((res) => ({ ...res, asked }));
  };
  const done = await change('tailscale', { ip: '100.64.0.10' });
  assert.deepEqual([done.ok, done.accessMode, done.asked], [true, 'tailscale', ['tailscale']]);
  assert.equal((await change('public', { ip: '8.8.8.8', now: 'tailscale' })).ok, true);
  const stuck = await change('tailscale', { ip: '8.8.8.8' });
  assert.equal(stuck.ok, true, 'the gateway already changed; DNS can take a minute');
  assert.match(stuck.message, /still moving/);
  assert.match((await change('tailscale', { ip: '100.64.0.10', obeys: false })).error, /didn't change/);
  assert.deepEqual((await change('tailscale', { ip: '', now: null })).asked, [], 'an old gateway is never asked');
  assert.equal((await change('open', { ip: '' })).ok, false);
});

const LUMEX_SHARING = {
  switches: { browser: { on: false, busy: false }, tv: { on: true, busy: false }, dlna: { on: true, busy: false } },
  streams: [{ id: 'dlna:192.168.1.9', source: 'dlna', title: 'Secret movie', device: 'Samsung TV', status: 'Streaming', delivery: 'direct', bitsPerSecond: 4e7 }],
  bitsPerSecond: 4e7, pairingCode: '482913', pending: [], limit: { maxBitrateMbps: 0, maxResolution: 0 },
};

test('PC agent carries the remote panel to the running Lumex, and says why when it can not', async (t) => {
  const file = path.join(tempDir(t), 'local-control.json');
  const key = 'k'.repeat(43);
  const seen = [];
  let answer = { ok: true, state: LUMEX_SHARING };
  let hang = false;
  const lumex = http.createServer(async (req, res) => {
    if (hang) return;
    if (req.headers['x-lumex-control-key'] !== key) return res.writeHead(403).end('{}');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push([req.method, req.url, raw && JSON.parse(raw)]);
    res.end(JSON.stringify(req.url === '/sharing' ? LUMEX_SHARING : answer));
  });
  await new Promise((resolve) => lumex.listen(0, '127.0.0.1', resolve));
  t.after(() => { lumex.closeAllConnections(); lumex.close(); });
  const { port } = lumex.address();
  const write = (value) => fs.writeFileSync(file, JSON.stringify({ port, key, pid: process.pid, ...value }));
  let running = false;
  const control = lumexControl.createLumexControl({ file, isRunning: async () => running, readTimeoutMs: 100, actTimeoutMs: 100 });

  assert.equal((await control.read()).reason, 'closed');
  running = true;
  assert.equal((await control.read()).reason, 'outdated', 'an older Lumex writes no file');
  assert.equal((await control.act({ type: 'switch' })).reason, 'outdated');

  write({});
  assert.deepEqual(await control.read(), { ok: true, state: LUMEX_SHARING });
  const action = { type: 'set-limit', maxBitrateMbps: 20, maxResolution: 0 };
  assert.deepEqual(await control.act(action), { ok: true, message: undefined, state: LUMEX_SHARING });
  assert.deepEqual(seen, [['GET', '/sharing', ''], ['POST', '/action', action]]);
  answer = { ok: false, message: 'That TV is no longer asking.', state: LUMEX_SHARING };
  assert.deepEqual(await control.act(action), { ok: false, error: 'That TV is no longer asking.', state: LUMEX_SHARING });

  write({ key: 'w'.repeat(43) });
  assert.equal((await control.read()).reason, 'silent');
  const asked = seen.length;
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  write({ pid: gone });
  assert.equal(await control.sharing(), null);
  for (const bad of [{ port: 0 }, { port: '80' }, { key: 'short' }, { key: 5 }, { pid: null }]) { write(bad); assert.equal(await control.sharing(), null); }
  assert.equal(seen.length, asked, 'a file left by a crash is not used');
  hang = true;
  write({});
  assert.equal(await control.sharing(), null);
});

test('Lumex counts as active while anything plays, on a TV or converted or not', async () => {
  const { summarize } = lumexControl;
  assert.equal(summarize(null), null);
  const summary = summarize(LUMEX_SHARING);
  assert.deepEqual(summary, { playing: 1, tvOn: true, dlnaOn: true }, 'no titles and no pairing code');
  assert.equal(summarize({ ...LUMEX_SHARING, streams: [{ status: 'Paused' }] }).playing, 0);

  const spec = { id: 'pc:lumex-browser', name: 'Lumex' };
  const pc = (sharing, over = {}) => ({
    id: 'pc', name: 'PC', online: true, sys: { locked: true, cpuPct: 2 }, gpu: { utilPct: 1, encPct: 0 },
    lumex: { appRunning: true, browserReady: false, accessMode: 'public', sharing }, ...over,
  });
  const probe = async (machine) => sanitizeServiceOutput(await lumexAdapter.probe(spec, { machine }));
  const dlna = await probe(pc(summary));
  assert.deepEqual([dlna.active, dlna.activeReason, dlna.statusText], [true, 'Streaming', 'TV app and DLNA on · Streaming']);
  const rule = validateAutoShutdownInput({ mode: 'idle', minutes: 1 }, 0);
  assert.equal(evaluateAutoShutdown(rule, pc(summary), 1000, [dlna]).view.pausedReason, 'Streaming');
  const quiet = await probe(pc({ ...summary, playing: 0 }));
  assert.deepEqual([quiet.active, quiet.statusText], [false, 'TV app and DLNA on · Browser off']);
  assert.equal(evaluateAutoShutdown(rule, pc({ ...summary, playing: 0 }), 1000, [quiet]).view.pausedReason, null);

  // The setting moves to the panel once Lumex has one, and an older Lumex keeps it on its page.
  assert.deepEqual([dlna.choice.inPanel, dlna.facts[0]], [true, { label: 'Who can connect', value: 'Public' }]);
  assert.equal((await probe(pc(null))).choice.inPanel, undefined);
  assert.deepEqual(dlna.panel, { id: 'lumex', label: 'Controls' });
  // Without an answer from Lumex, a converted browser stream still counts.
  const old = pc(undefined, { gpu: { utilPct: 5, encPct: 20 } });
  assert.equal((await probe({ ...old, lumex: { ...old.lumex, browserReady: true } })).active, true);
  for (const panel of [null, {}, { id: '../x' }, { id: 'a/b' }, { id: 5 }]) assert.equal(sanitizeServiceOutput({ id: 'x', panel }).panel, null);
});

test('Hub opens the remote panel only on request, keeps its checks, and says when the PC is asleep or old', async (t) => {
  const dir = tempDir(t);
  const received = [];
  let old = false;
  const agent = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.url === '/api/lumex/panel') {
      if (old) return res.writeHead(404).end('Not found');
      if (req.method === 'POST') received.push([req.headers['x-fleet-action'], JSON.parse(raw)]);
      return res.end(JSON.stringify({ ok: true, state: LUMEX_SHARING }));
    }
    res.end(JSON.stringify({ agentVersion: 8, mode: 'Normal', sys: { cpuPct: 4 }, lumex: { appRunning: true, browserReady: true, sharing: lumexControl.summarize(LUMEX_SHARING) } }));
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ machines: [
    { id: 'pc', type: 'remote-win', name: 'PC', agentUrl: `http://127.0.0.1:${agent.address().port}` },
    { id: 'off', type: 'remote-win', name: 'Other PC', agentUrl: `http://127.0.0.1:${await freePort()}` },
  ], services: [
    { id: 'pc:lumex-browser', name: 'Lumex', machineId: 'pc', icon: 'lumex', adapter: 'lumex' },
    { id: 'off:lumex-browser', name: 'Lumex', machineId: 'off', icon: 'lumex', adapter: 'lumex' },
  ] }));
  const port = await freePort();
  const hub = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mjs', import.meta.url)), '--local'], {
    env: { ...process.env, FLEET_CONFIG: configPath, FLEET_PREFS: path.join(dir, 'prefs.json'), FLEET_DROP_DIR: path.join(dir, 'drop'), FLEET_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  await once(hub.stdout, 'data');
  const base = `http://127.0.0.1:${port}`;
  const panel = async (id, init) => {
    const res = await fetch(`${base}/api/services/${id}/panel`, init);
    return { status: res.status, data: await res.json() };
  };
  const post = (body, headers = { 'X-Fleet-Action': '1' }) => panel('pc:lumex-browser', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.deepEqual((await panel('pc%3Alumex-browser')).status, 200, 'as the page sends it');
  assert.deepEqual((await panel('pc:lumex-browser')).data, { ok: true, state: LUMEX_SHARING });
  const fleet = await (await fetch(`${base}/api/fleet?fresh=1`)).text();
  assert.match(fleet, /"panel":\{"id":"lumex"/);
  assert.doesNotMatch(fleet, /482913|Secret movie/, 'the code and titles stay in the panel');

  const action = { type: 'switch', name: 'dlna', on: true };
  assert.equal((await post(action, {})).status, 403);
  assert.equal((await post(action, { 'X-Fleet-Action': '1', Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ on: true })).status, 400);
  assert.deepEqual(received, []);
  assert.equal((await post(action)).data.ok, true);
  assert.deepEqual(received, [['1', action]]);

  assert.equal((await panel('off:lumex-browser')).data.reason, 'asleep');
  assert.equal((await panel('nope')).status, 404);
  old = true;
  const outdated = (await panel('pc:lumex-browser')).data;
  assert.deepEqual([outdated.ok, outdated.reason], [false, 'agent']);
  assert.match(outdated.error, /Update the PC agent/);

  for (const [file, type] of [['lumex-panel.js', /javascript/], ['lumex-panel.css', /css/]]) {
    const res = await fetch(`${base}/${file}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), type);
  }
  assert.equal((await fetch(`${base}/other-panel.js`)).status, 404);
});
