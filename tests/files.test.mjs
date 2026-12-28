import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createFilesHandler, filesAccess, filesRefusal } from '../hub/files.mjs';
import agentFiles from '../agent-win/files.js';

const PHONE = '100.64.0.2';
const MB = 1024 * 1024;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** A home folder with something of everything, plus an `outside` folder nothing may reach. */
function makeHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const write = (rel, content = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  };
  write('outside/private.txt', 'private');
  write('home/Documents/note10.md', '# Ten');
  write('home/Documents/note2.md', '# Two');
  write('home/Documents/page.html', '<script>alert(1)</script>');
  write('home/Documents/photo.png', PNG);
  write('home/Documents/empty.txt', '');
  write('home/Documents/å "quote%.bin'.replaceAll('"', process.platform === 'win32' ? '' : '"'), 'bytes');
  write('home/Documents/big.txt', Buffer.alloc(512 * 1024 + 1, 97));
  write('home/Documents/zoo/inner/deep.js', 'export {};');
  write('home/Documents/alpha/a.txt');
  for (const name of ['.env', '.env.local', '.ssh/config', '.aws/config', 'server.pem', 'tls.KEY', 'id_rsa', 'id_ed25519.pub', 'credentials.json', '.DS_Store']) write(`home/Documents/${name}`, 'secret');
  // A junction, so this also works on Windows without extra rights. Other systems ignore the type.
  fs.symlinkSync(path.join(dir, 'outside'), path.join(home, 'Documents', 'escape'), 'junction');
  fs.symlinkSync(path.join(home, 'Documents', 'alpha'), path.join(home, 'Documents', 'shortcut'), 'junction');
  fs.symlinkSync(path.join(home, 'Documents', '.ssh'), path.join(home, 'Documents', 'innocent'), 'junction');
  return { dir, home, docs: path.join(home, 'Documents') };
}

async function serve(t, handler) {
  const server = http.createServer(async (req, res) => {
    if (await handler(req, res)) return;
    res.writeHead(404);
    res.end('Not found');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

/** A request with exactly these headers, which fetch() doesn't allow. */
function ask(port, url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, agent: false }, async (res) => {
      const chunks = [];
      try {
        for await (const chunk of res) chunks.push(chunk);
      } catch (err) { return reject(err); }
      const raw = Buffer.concat(chunks);
      let json = null;
      try { json = JSON.parse(raw); } catch {}
      resolve({ status: res.statusCode, headers: res.headers, raw, text: raw.toString(), json });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const query = (params) => new URLSearchParams(params).toString();
const at = (rel, extra = {}) => query({ root: 'documents', path: rel, ...extra });
// Keeps the connection open like a browser, so an answer sent before the whole file has arrived still gets through.
const upload = (port, base, params, body, headers = {}) => ask(port, `${base}/upload?${query({ root: 'documents', ...params })}`, {
  method: 'POST', body, headers: { 'X-Fleet-Action': '1', Connection: 'keep-alive', 'Content-Length': Buffer.byteLength(body), ...headers },
});

async function startHub(t, { home, machines, ...options } = {}) {
  const access = filesAccess(undefined, { devices: [PHONE] });
  const port = await serve(t, createFilesHandler({
    access, home, machines: machines || [{ id: 'mac', type: 'local-mac' }], ...options,
  }));
  return { port, base: '/api/machines/mac/files' };
}

/* ---------- Who may use it ---------- */

test('files: follows the terminal devices unless it has its own, and can be turned off', () => {
  const terminal = { devices: [PHONE] };
  assert.deepEqual(filesAccess(undefined, terminal), { devices: [PHONE], roots: null });
  assert.deepEqual(filesAccess(true, terminal), { devices: [PHONE], roots: null });
  assert.deepEqual(filesAccess({ devices: ['100.64.0.7'] }, terminal), { devices: ['100.64.0.7'], roots: null });
  assert.deepEqual(filesAccess({ devices: ['100.64.0.7'] }, undefined), { devices: ['100.64.0.7'], roots: null });
  assert.equal(filesAccess(false, terminal), null);
  assert.equal(filesAccess({ devices: [] }, terminal), null);
  for (const off of [undefined, false, { devices: [] }]) assert.equal(filesAccess(undefined, off), null);

  const root = { id: 'work', label: 'Work', path: path.resolve('/srv/work') };
  assert.deepEqual(filesAccess({ roots: [root] }, terminal), { devices: [PHONE], roots: [root] });
  assert.equal(filesAccess({ roots: [{ id: 'x', path: '~/x' }] }, terminal).roots[0].path, path.join(os.homedir(), 'x'));
  assert.throws(() => filesAccess({ devices: ['iphone'] }, terminal), /files\.devices/);
  assert.throws(() => filesAccess('yes', terminal), /files must be/);
  for (const roots of [[], {}, [{ id: 'x', path: 'relative' }], [{ id: '../x', path: '/x' }], [root, root]]) {
    assert.throws(() => filesAccess({ roots }, terminal), /files\.roots/);
  }
});

test('files: only this Mac and listed devices, never the internet or another site', () => {
  const access = filesAccess(undefined, { devices: [PHONE] });
  const opts = { hosts: ['mac.x.ts.net'], own: ['127.0.0.1', '100.64.0.1'] };
  const check = (remoteAddress, headers = {}, a = access) => filesRefusal({ socket: { remoteAddress }, headers: { host: '127.0.0.1:8788', ...headers } }, a, opts);
  assert.match(check('127.0.0.1', {}, null), /turned off/);
  assert.equal(check('127.0.0.1'), null);
  assert.equal(check(PHONE, { host: '100.64.0.1:8788', 'sec-fetch-site': 'same-origin' }), null);
  assert.equal(check('127.0.0.1', { host: 'mac.x.ts.net', 'x-forwarded-for': PHONE }), null);
  assert.match(check('100.64.0.9'), /may not browse files/);
  assert.match(check('100.64.0.9', { 'x-forwarded-for': PHONE }), /may not browse files/);
  assert.match(check('127.0.0.1', { 'x-forwarded-for': `${PHONE}, 100.64.0.9` }), /may not browse files/);
  assert.match(check('127.0.0.1', { 'tailscale-funnel-request': '?1' }), /internet/);
  assert.match(check('127.0.0.1', { host: 'evil.example' }), /Wrong address/);
  for (const site of ['cross-site', 'same-site']) assert.match(check('127.0.0.1', { 'sec-fetch-site': site }), /Cross-site/);
});

test('files: every route refuses strangers before it looks at anything', async (t) => {
  const { home, docs } = makeHome(t);
  const { port, base } = await startHub(t, { home });
  const strangers = {
    'unlisted device': { 'x-forwarded-for': '100.64.0.9' },
    funnel: { 'tailscale-funnel-request': '?1' },
    'other site': { 'sec-fetch-site': 'cross-site' },
    'rebound name': { host: 'evil.example' },
  };
  for (const [who, headers] of Object.entries(strangers)) {
    assert.deepEqual((await ask(port, '/api/files/status', { headers })).json, { allowed: false }, who);
    for (const url of [base, `${base}?${at('')}`, `${base}/content?${at('note2.md')}`, '/api/machines/nope/files']) {
      assert.equal((await ask(port, url, { headers })).status, 403, `${who}: ${url}`);
    }
    assert.equal((await upload(port, base, { name: 'x.txt' }, 'x', headers)).status, 403, who);
  }
  assert.deepEqual((await ask(port, '/api/files/status')).json, { allowed: true });
  assert.deepEqual((await ask(port, '/api/files/status', { headers: { 'x-forwarded-for': PHONE } })).json, { allowed: true });

  // An upload also needs the header other sites can't send, and an Origin that matches.
  assert.equal((await upload(port, base, { name: 'x.txt' }, 'x', { 'X-Fleet-Action': '0' })).status, 403);
  assert.equal((await upload(port, base, { name: 'x.txt' }, 'x', { Origin: 'https://evil.example' })).status, 403);
  assert.equal(fs.existsSync(path.join(docs, 'x.txt')), false);

  // Anything else is left to the Hub.
  for (const [method, url] of [['GET', '/api/fleet'], ['POST', base], ['GET', `${base}/upload`], ['GET', `${base}/other`]]) {
    assert.equal((await ask(port, url, { method })).text, 'Not found', `${method} ${url}`);
  }
  assert.equal((await ask(port, '/api/machines/nope/files')).status, 404);
});

test('files: turned off means off', async (t) => {
  const port = await serve(t, createFilesHandler({ access: null, machines: [{ id: 'mac', type: 'local-mac' }] }));
  assert.deepEqual((await ask(port, '/api/files/status')).json, { allowed: false });
  assert.equal((await ask(port, '/api/machines/mac/files')).status, 403);
});

/* ---------- What it shows ---------- */

test('files: lists the folders that exist, then folders before files in natural order', async (t) => {
  const { home } = makeHome(t);
  const { port, base } = await startHub(t, { home });
  assert.deepEqual((await ask(port, base)).json, { root: null, roots: [{ id: 'documents', label: 'Documents' }], path: '', parent: null, entries: [] });

  const { json } = await ask(port, `${base}?${at('')}`);
  assert.equal(json.root, 'documents');
  assert.equal(json.path, '');
  assert.equal(json.parent, null);
  const names = json.entries.map((e) => e.name);
  assert.deepEqual(names.slice(0, 3), ['alpha', 'shortcut', 'zoo']);
  assert.ok(names.indexOf('note2.md') < names.indexOf('note10.md'));
  assert.equal(names.length, 10, names.join(', ')); // no secrets, clutter or links that lead out
  const entry = (name) => json.entries.find((e) => e.name === name);
  assert.deepEqual({ ...entry('note2.md'), mtimeMs: 0 }, { name: 'note2.md', kind: 'file', size: 5, mtimeMs: 0, ext: 'md', previewable: true, preview: 'text' });
  assert.deepEqual({ ...entry('zoo'), mtimeMs: 0 }, { name: 'zoo', kind: 'dir', size: null, mtimeMs: 0, ext: '', previewable: false, preview: null });
  assert.ok(entry('zoo').mtimeMs > 0);
  assert.equal(entry('photo.png').preview, 'image');
  assert.deepEqual([entry('big.txt').previewable, entry('big.txt').preview], [true, 'text-part']);

  const inner = (await ask(port, `${base}?${at('zoo/inner')}`)).json;
  assert.deepEqual([inner.path, inner.parent, inner.entries.map((e) => e.name)], ['zoo/inner', 'zoo', ['deep.js']]);
  assert.equal((await ask(port, `${base}?${at('zoo')}`)).json.parent, '');
  assert.equal((await ask(port, `${base}?${at('shortcut')}`)).json.entries[0].name, 'a.txt');
  assert.equal((await ask(port, `${base}?${at('gone')}`)).status, 404);
  assert.equal((await ask(port, `${base}?${at('note2.md')}`)).status, 400);
  assert.equal((await ask(port, `${base}?${query({ root: 'downloads' })}`)).status, 404);
  assert.equal((await ask(port, `${base}?${query({ root: 'other' })}`)).status, 404);
});

test('files: nothing outside the folder can be reached', async (t) => {
  const { dir, home } = makeHome(t);
  const { port, base } = await startHub(t, { home });
  const outside = path.join(dir, 'outside', 'private.txt');
  const paths = ['..', '../..', '../../outside/private.txt', 'zoo/../../../outside/private.txt', './note2.md', 'zoo//inner', outside, '/etc/passwd',
    '..\\..\\outside', 'note2.md\0.png', 'escape', 'escape/private.txt'];
  for (const rel of paths) {
    for (const url of [`${base}?${at(rel)}`, `${base}/content?${at(rel)}`]) {
      const res = await ask(port, url);
      assert.ok([400, 403].includes(res.status), `${JSON.stringify(rel)} gave ${res.status}`);
      assert.ok(!res.text.includes(dir) && !res.text.includes('private'), 'names nothing outside');
    }
    assert.ok([400, 403].includes((await upload(port, base, { path: rel, name: 'x.txt' }, 'x')).status), rel);
  }
  assert.deepEqual(fs.readdirSync(path.join(dir, 'outside')), ['private.txt']);
  // Escaped twice is a name, not a way up.
  assert.equal((await ask(port, `${base}/content?root=documents&path=%252e%252e%252foutside`)).status, 404);
});

test('files: a link to a file outside is refused too', async (t) => {
  const { dir, docs, home } = makeHome(t);
  try {
    fs.symlinkSync(path.join(dir, 'outside', 'private.txt'), path.join(docs, 'link.txt'));
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('Windows needs extra rights to make this link');
    throw err;
  }
  const { port, base } = await startHub(t, { home });
  assert.equal((await ask(port, `${base}/content?${at('link.txt')}`)).status, 403);
  assert.ok(!(await ask(port, `${base}?${at('')}`)).text.includes('link.txt'));
  // Replacing it must not write through it.
  assert.equal((await upload(port, base, { name: 'link.txt', overwrite: '1' }, 'changed')).status, 409);
  assert.equal(fs.readFileSync(path.join(dir, 'outside', 'private.txt'), 'utf8'), 'private');
});

test('files: keys and passwords stay closed', async (t) => {
  const { home, docs } = makeHome(t);
  const { port, base } = await startHub(t, { home });
  for (const rel of ['.env', '.ENV', '.env.local', '.ssh', '.ssh/config', '.aws/config', 'server.pem', 'tls.KEY', 'id_rsa', 'id_ed25519.pub', 'credentials.json', 'innocent', 'innocent/config']) {
    for (const url of [`${base}?${at(rel)}`, `${base}/content?${at(rel, { download: '1' })}`]) {
      const res = await ask(port, url);
      assert.equal(res.status, 403, rel);
      assert.ok(!res.text.includes('secret'));
    }
  }
  for (const name of ['.env', '.env.production', 'new.pem', 'id_rsa']) {
    assert.equal((await upload(port, base, { name, overwrite: '1' }, 'x')).status, 403, name);
  }
  assert.equal(fs.readFileSync(path.join(docs, '.env'), 'utf8'), 'secret');
  for (const name of ['.gnupg', '.kube', 'Keychains', 'id_rsa_old', 'credentials', '.ſsh', '.ssh.', '.env ']) assert.equal(agentFiles.isSecretName(name), true, name);
  for (const name of ['environment.md', 'key.txt', 'monkey', 'ssh.md', 'my-credentials.md']) assert.equal(agentFiles.isSecretName(name), false, name);
});

/* ---------- Reading ---------- */

test('files: shows text and images, and sends everything else as a download', async (t) => {
  const { home, docs } = makeHome(t);
  const { port, base } = await startHub(t, { home });
  const get = (rel, extra) => ask(port, `${base}/content?${at(rel, extra)}`);

  const text = await get('note2.md');
  assert.equal(text.text, '# Two');
  assert.equal(text.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(text.headers['content-disposition'], /^inline;/);
  assert.equal(text.headers['x-content-type-options'], 'nosniff');
  assert.match(text.headers['content-security-policy'], /sandbox/);
  assert.equal((await get('page.html')).headers['content-type'], 'text/plain; charset=utf-8');

  const image = await get('photo.png');
  assert.equal(image.headers['content-type'], 'image/png');
  assert.deepEqual(image.raw, PNG);

  const saved = await get('note2.md', { download: '1' });
  assert.equal(saved.headers['content-type'], 'application/octet-stream');
  assert.equal(saved.headers['content-disposition'], `attachment; filename="note2.md"; filename*=UTF-8''note2.md`);
  assert.equal(saved.headers['content-length'], '5');

  const big = await get('big.txt');
  assert.match(big.headers['content-disposition'], /^attachment;/);
  assert.equal(big.raw.length, 512 * 1024 + 1);
  assert.equal((await get('empty.txt')).raw.length, 0);

  const odd = fs.readdirSync(docs).find((name) => name.endsWith('.bin'));
  const { headers } = await get(odd);
  const [, ascii, encoded] = headers['content-disposition'].match(/^attachment; filename="([^"]*)"; filename\*=UTF-8''(\S+)$/);
  assert.match(ascii, /^[\x20-\x7e]+$/);
  assert.equal(decodeURIComponent(encoded), odd);

  assert.equal((await get('zoo')).status, 400);
  assert.equal((await get('')).status, 400);
  assert.equal((await get('gone.txt')).status, 404);
  assert.equal(agentFiles.previewKind('a.png', 15 * MB), 'image');
  assert.equal(agentFiles.previewKind('a.png', 15 * MB + 1), null);
  assert.equal(agentFiles.previewKind('Dockerfile', 10), 'text');
  assert.equal(agentFiles.previewKind('a.exe', 10), null);
  for (const [name, kind, type] of [['a.pdf', 'pdf', 'application/pdf'], ['a.MP4', 'video', 'video/mp4'], ['a.mp3', 'audio', 'audio/mpeg'], ['a.heic', 'image', 'image/heic']]) {
    assert.equal(agentFiles.previewKind(name, MB), kind);
    assert.equal(agentFiles.contentHeaders(name, MB)['Content-Type'], type);
    assert.equal(agentFiles.contentHeaders(name, MB, true)['Content-Type'], 'application/octet-stream');
  }
  // `sandbox` would turn off the browser's own PDF viewer. Everything else keeps it.
  assert.doesNotMatch(agentFiles.contentHeaders('a.pdf', 10)['Content-Security-Policy'], /sandbox/);
  assert.match(agentFiles.contentHeaders('a.mp4', 10)['Content-Security-Policy'], /sandbox/);
});

test('files: sends a part of a file when asked, from the Mac and through the PC agent', async (t) => {
  const { dir, home, docs } = makeHome(t);
  fs.writeFileSync(path.join(docs, 'film.mp4'), '0123456789');
  const settingsFile = path.join(dir, 'none.json');
  const agentPort = await serve(t, agentFiles.createAgentFiles({ home, settingsFile }));
  const { port } = await startHub(t, { home, machines: [{ id: 'mac', type: 'local-mac' }, { id: 'pc', type: 'remote-win', agentUrl: `http://127.0.0.1:${agentPort}` }] });
  for (const id of ['mac', 'pc']) {
    const get = (range, rel = 'film.mp4', headers = {}) => ask(port, `/api/machines/${id}/files/content?${at(rel)}`, { headers: { ...(range && { Range: range }), ...headers } });
    const whole = await get();
    assert.deepEqual([whole.status, whole.text, whole.headers['accept-ranges'], whole.headers['content-range']], [200, '0123456789', 'bytes', undefined], id);
    for (const [range, text, sent] of [['bytes=0-3', '0123', '0-3'], ['bytes=4-', '456789', '4-9'], ['bytes=-3', '789', '7-9'], ['bytes=8-99', '89', '8-9'], ['bytes=-99', '0123456789', '0-9']]) {
      const part = await get(range);
      assert.deepEqual([part.status, part.text, part.headers['content-range'], part.headers['content-length'], part.headers['content-type']],
        [206, text, `bytes ${sent}/10`, String(text.length), 'video/mp4'], `${id} ${range}`);
    }
    for (const range of ['bytes=10-', 'bytes=-0']) assert.equal((await get(range)).status, 416, `${id} ${range}`);
    for (const range of ['bytes=5-2', 'bytes=0-1,4-5', 'lines=1-2', 'bytes=-']) assert.equal((await get(range)).status, 200, `${id} ${range}`);
    // A part of a closed or missing file is as closed as the whole.
    assert.equal((await get('bytes=0-1', '.env')).status, 403);
    assert.equal((await get('bytes=0-1', 'gone.txt')).status, 404);
    assert.equal((await get('bytes=0-1', 'film.mp4', { 'x-forwarded-for': '100.64.0.9' })).status, 403);
  }
});

/* ---------- Uploading ---------- */

test('files: uploads, and replaces only when asked to', async (t) => {
  const { home, docs } = makeHome(t);
  const { port, base } = await startHub(t, { home });
  const read = (rel) => fs.readFileSync(path.join(docs, rel), 'utf8');

  const added = await upload(port, base, { path: 'zoo', name: 'ny fil.txt' }, 'first');
  assert.deepEqual([added.status, added.json], [200, { ok: true, name: 'ny fil.txt', size: 5, replaced: false }]);
  const again = await upload(port, base, { path: 'zoo', name: 'ny fil.txt' }, 'second');
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already exists/);
  assert.equal(read('zoo/ny fil.txt'), 'first');
  if (process.platform !== 'win32') fs.chmodSync(path.join(docs, 'zoo/ny fil.txt'), 0o755);
  assert.equal((await upload(port, base, { path: 'zoo', name: 'ny fil.txt', overwrite: '1' }, 'second')).json.replaced, true);
  assert.equal(read('zoo/ny fil.txt'), 'second');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(docs, 'zoo/ny fil.txt')).mode & 0o777, 0o755);

  for (const name of ['', '.', '..', '../up.txt', 'a/b.txt', 'a\\b.txt', 'a\0.txt', 'x'.repeat(256)]) {
    assert.equal((await upload(port, base, { name }, 'x')).status, 400, JSON.stringify(name));
  }
  assert.equal((await upload(port, base, { name: 'zoo', overwrite: '1' }, 'x')).status, 409);
  assert.equal((await upload(port, base, { path: 'note2.md', name: 'x.txt' }, 'x')).status, 400);
  assert.equal((await upload(port, base, { path: 'gone', name: 'x.txt' }, 'x')).status, 404);
  assert.deepEqual(fs.readdirSync(path.join(docs, 'zoo')).sort(), ['inner', 'ny fil.txt'], 'leaves no part files');
});

test('files: too large or broken uploads leave nothing behind', async (t) => {
  const { home, docs } = makeHome(t);
  const { port, base } = await startHub(t, { home, maxUploadBytes: MB });
  const before = fs.readdirSync(docs);
  const announced = await upload(port, base, { name: 'big.bin' }, Buffer.alloc(MB + 1));
  assert.deepEqual([announced.status, announced.json.error], [413, 'Files can be up to 1 MB.']);
  assert.equal((await upload(port, base, { name: 'fits.bin' }, Buffer.alloc(MB))).status, 200);
  fs.rmSync(path.join(docs, 'fits.bin'));

  // Without a length it is only noticed on the way, and then the connection is cut or answered.
  const url = `${base}/upload?${query({ root: 'documents', name: 'big.bin' })}`;
  await ask(port, url, { method: 'POST', headers: { 'X-Fleet-Action': '1', 'Transfer-Encoding': 'chunked' }, body: Buffer.alloc(2 * MB) })
    .then((res) => assert.equal(res.status, 413), () => {});

  // The phone goes away halfway through replacing a file.
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `${base}/upload?${at('', { name: 'note2.md', overwrite: '1' })}`, headers: { 'X-Fleet-Action': '1', 'Content-Length': 1000 } });
  req.on('error', () => {});
  req.write('half');
  const partial = () => fs.readdirSync(docs).some((name) => name.startsWith('.fleet-upload-'));
  const until = async (done) => { for (let i = 0; i < 200 && !done(); i += 1) await new Promise((r) => setTimeout(r, 10)); assert.ok(done()); };
  await until(partial);
  req.destroy();
  await until(() => !partial());
  assert.equal(fs.readFileSync(path.join(docs, 'note2.md'), 'utf8'), '# Two');
  assert.deepEqual(fs.readdirSync(docs), before);
});

/* ---------- The PC ---------- */

test('files: the PC agent answers only the Hub, and nobody until it is set up', async (t) => {
  const own = ['127.0.0.1', '100.64.0.5'];
  const check = (remoteAddress, headers = {}, devices = ['100.64.0.1']) => agentFiles.agentRefusal(
    { socket: { remoteAddress }, headers: { host: '100.64.0.5:8787', 'x-fleet-action': '1', ...headers } }, devices, own);
  assert.equal(check('100.64.0.1'), null);
  assert.equal(check('::ffff:100.64.0.1', { host: 'pc.x.ts.net:8787' }), null);
  assert.match(check('100.64.0.1', {}, []), /files\.json/);
  assert.match(check('100.64.0.9', { 'x-forwarded-for': '100.64.0.1' }), /files\.json/);
  // A web page open on the Hub's own computer
  assert.match(check('100.64.0.1', { 'x-fleet-action': undefined }), /X-Fleet-Action/);
  assert.match(check('100.64.0.1', { host: 'evil.example:8787' }), /Wrong address/);

  const { dir, home } = makeHome(t);
  const settingsFile = path.join(dir, 'files.json');
  const handler = agentFiles.createAgentFiles({ home, settingsFile, own: ['100.64.0.5'] });
  const port = await serve(t, handler);
  const headers = { 'x-fleet-action': '1', host: 'pc' };
  assert.equal((await ask(port, '/files', { headers })).status, 403);
  fs.writeFileSync(settingsFile, '\uFEFF{ "devices": ["127.0.0.1"] }');
  assert.equal((await ask(port, '/files', { headers })).json.roots[0].id, 'documents');
  t.mock.method(console, 'error', () => {});
  fs.writeFileSync(settingsFile, '{ nope');
  assert.equal((await ask(port, '/files', { headers })).status, 500);
  assert.equal((await ask(port, '/api/status')).text, 'Not found');
});

test('the PC agent answers status and controls only for this PC and the Hub', (t) => {
  const { dir } = makeHome(t);
  const settingsFile = path.join(dir, 'files.json');
  const guard = agentFiles.createAgentGuard({ settingsFile, own: ['127.0.0.1', '100.64.0.5'] });
  const from = (remoteAddress, host = '100.64.0.5:8787') => guard({ socket: { remoteAddress }, headers: { host } });
  // Before files.json exists
  assert.equal(from('100.64.0.5'), null);
  assert.match(from('100.64.0.1'), /files\.json/);
  fs.writeFileSync(settingsFile, '{ "devices": ["100.64.0.1"] }');
  assert.equal(from('100.64.0.1'), null);
  assert.equal(from('100.64.0.1', 'pc.x.ts.net:8787'), null);
  assert.match(from('100.64.0.9'), /files\.json/);
  assert.match(from('100.64.0.1', 'evil.example:8787'), /Wrong address/);
  assert.match(from('127.0.0.1', 'evil.example:8787'), /Wrong address/);
  t.mock.method(console, 'error', () => {});
  fs.writeFileSync(settingsFile, '{ nope');
  assert.match(from('100.64.0.1'), /mistake/);
});

test('files: Windows names that mean something else are refused', () => {
  for (const name of ['note.txt:hidden', '.env::$DATA', 'C:', 'NUL', 'com1.txt', 'name.', 'name ', 'a*b', 'a?b', '.env.']) {
    assert.throws(() => agentFiles.checkName(name, true), undefined, name);
  }
  for (const name of ['note.txt', 'console.log', 'Ny mapp (2)', '.gitignore']) assert.doesNotThrow(() => agentFiles.checkName(name, true), name);
});

test('files: browses the PC through its agent', async (t) => {
  const { dir, home, docs } = makeHome(t);
  const agentPort = await serve(t, agentFiles.createAgentFiles({ home, settingsFile: path.join(dir, 'none.json') }));
  const { port } = await startHub(t, { machines: [{ id: 'pc', type: 'remote-win', agentUrl: `http://127.0.0.1:${agentPort}/` }] });
  const base = '/api/machines/pc/files';

  assert.deepEqual((await ask(port, base)).json.roots, [{ id: 'documents', label: 'Documents' }]);
  assert.equal((await ask(port, `${base}?${at('zoo/inner')}`)).json.entries[0].name, 'deep.js');
  const text = await ask(port, `${base}/content?${at('note2.md')}`);
  assert.deepEqual([text.text, text.headers['content-type'], text.headers['x-content-type-options']], ['# Two', 'text/plain; charset=utf-8', 'nosniff']);
  assert.match((await ask(port, `${base}/content?${at('note2.md', { download: '1' })}`)).headers['content-disposition'], /^attachment;/);
  assert.equal((await ask(port, `${base}/content?${at('gone.txt')}`)).status, 404, 'a missing file is not an old agent');
  for (const rel of ['../..', '.env', 'escape/private.txt', 'innocent']) assert.ok([400, 403].includes((await ask(port, `${base}/content?${at(rel)}`)).status), rel);

  const big = Buffer.alloc(3 * MB, 'fleet');
  assert.equal((await upload(port, base, { name: 'big.bin' }, big)).status, 200);
  assert.ok(fs.readFileSync(path.join(docs, 'big.bin')).equals(big));
  assert.ok((await ask(port, `${base}/content?${at('big.bin')}`)).raw.equals(big));
  assert.equal((await upload(port, base, { name: 'big.bin' }, big)).status, 409);
  assert.equal((await upload(port, base, { name: 'big.bin', overwrite: '1' }, 'small')).json.replaced, true);
  assert.equal((await ask(port, `${base}/content?${at('note2.md')}`, { headers: { 'x-forwarded-for': '100.64.0.9' } })).status, 403);
});

test('files: says so when the PC agent is too old, asleep or lying about a type', async (t) => {
  const oldAgent = await serve(t, async () => false);
  const liar = await serve(t, async (_req, res) => {
    res.writeHead(200, { 'X-Fleet-Files': '1', 'Content-Type': 'text/html', 'Content-Length': '2' });
    res.end('hi');
    return true;
  });
  const gone = http.createServer().listen(0, '127.0.0.1');
  await once(gone, 'listening');
  const gonePort = gone.address().port;
  gone.close();
  const silent = await serve(t, () => new Promise(() => {}));
  const pc = (id, port) => ({ id, name: id, type: 'remote-win', agentUrl: `http://127.0.0.1:${port}` });
  const { port } = await startHub(t, {
    machines: [pc('old', oldAgent), pc('gone', gonePort), pc('silent', silent), pc('liar', liar), { id: 'nas', type: 'other' }], agentTimeoutMs: 150,
  });
  const unsupported = { supported: false, error: 'Update PC agent to browse Windows files.' };
  const old = await ask(port, '/api/machines/old/files');
  assert.deepEqual([old.status, old.json], [501, unsupported]);
  assert.equal((await upload(port, '/api/machines/old/files', { name: 'x.txt' }, 'x')).status, 501);
  for (const id of ['gone', 'silent']) {
    const res = await ask(port, `/api/machines/${id}/files`);
    assert.deepEqual([res.status, res.json], [502, { error: `${id} isn't answering.` }]);
  }
  const lie = await ask(port, `/api/machines/liar/files/content?${at('page.bin')}`);
  assert.deepEqual([lie.headers['content-type'], lie.headers['content-disposition'].split(';')[0]], ['application/octet-stream', 'attachment']);
  assert.equal((await ask(port, '/api/machines/nas/files')).status, 501);
});
