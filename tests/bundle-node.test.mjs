import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  bundledNodePath,
  defaultNodeDir,
  downloadVerifiedArchive,
  expectedHash,
  installBundledNode,
  nodeArchiveName,
  nodeDistUrl,
  nodeFileKey,
  parseSha256Sums,
  pickNodeRelease,
} from '../scripts/bundle-node.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-node-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonResponse(body, status = 200) {
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    arrayBuffer: async () => buf,
  };
}

const index = [
  { version: 'v27.0.0-alpha.0.1.0', lts: false, files: ['osx-arm64-tar', 'win-x64-zip'] },
  { version: 'v26.15.1', lts: 'Lithium', files: ['osx-arm64-tar', 'osx-x64-tar', 'linux-x64', 'linux-arm64', 'win-x64-zip', 'win-arm64-zip'] },
  { version: 'v26.15.0', lts: 'Lithium', files: ['osx-arm64-tar', 'win-x64-zip'] },
  { version: 'v24.24.0', lts: 'Krypton', files: ['osx-arm64-tar', 'osx-x64-tar', 'win-x64-zip'] },
  { version: 'v20.19.0', lts: 'Iron', files: ['osx-arm64-tar', 'osx-x64-tar', 'win-x64-zip'] },
  { version: 'v18.20.0', lts: 'Hydrogen', files: ['osx-x64-tar', 'win-x64-zip'] },
  { version: 'v26.12.0', lts: false, files: ['osx-x64-tar', 'win-x64-zip'] },
];

test('Node archive names and dist URLs follow OS and arch', () => {
  assert.equal(nodeFileKey('darwin', 'arm64'), 'osx-arm64-tar');
  assert.equal(nodeFileKey('darwin', 'x64'), 'osx-x64-tar');
  assert.equal(nodeFileKey('win32', 'x64'), 'win-x64-zip');
  assert.equal(nodeFileKey('win32', 'arm64'), 'win-arm64-zip');
  assert.equal(nodeArchiveName('v26.15.1', 'darwin', 'arm64'), 'node-v26.15.1-darwin-arm64.tar.gz');
  assert.equal(nodeArchiveName('v26.15.1', 'darwin', 'x64'), 'node-v26.15.1-darwin-x64.tar.gz');
  assert.equal(nodeArchiveName('v26.15.1', 'win32', 'x64'), 'node-v26.15.1-win-x64.zip');
  assert.equal(nodeDistUrl('v26.15.1', 'SHASUMS256.txt'), 'https://nodejs.org/dist/v26.15.1/SHASUMS256.txt');
  assert.equal(
    nodeDistUrl('v26.15.1', 'node-v26.15.1-darwin-arm64.tar.gz'),
    'https://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz',
  );
  assert.throws(() => nodeFileKey('darwin', 'ia32'), /darwin ia32/);
  assert.throws(() => nodeFileKey('freebsd', 'x64'), /freebsd x64/);
  assert.throws(() => nodeArchiveName('v26.15.1-rc.1', 'darwin', 'arm64'), /version/);
  assert.throws(() => nodeDistUrl('v26.15.1', '../SHASUMS256.txt'), /file name/);
  assert.equal(bundledNodePath('/opt/fleet/node', 'darwin'), path.join('/opt/fleet/node', 'bin', 'node'));
  assert.equal(bundledNodePath('C:\\fleet\\node', 'win32'), path.join('C:\\fleet\\node', 'node.exe'));
  assert.match(defaultNodeDir({ platform: 'darwin', env: {}, homedir: '/Users/fleet' }), /fleet\/node$/);
});

test('the release picker takes the newest Node 20+ LTS that has that OS and arch', () => {
  assert.deepEqual(pickNodeRelease(index, { platform: 'darwin', arch: 'arm64' }), {
    version: 'v26.15.1',
    archive: 'node-v26.15.1-darwin-arm64.tar.gz',
    fileKey: 'osx-arm64-tar',
  });
  assert.equal(pickNodeRelease(index, { platform: 'darwin', arch: 'x64' }).archive, 'node-v26.15.1-darwin-x64.tar.gz');
  assert.equal(pickNodeRelease(index, { platform: 'win32', arch: 'x64' }).archive, 'node-v26.15.1-win-x64.zip');
  assert.equal(pickNodeRelease(index, { platform: 'win32', arch: 'arm64' }).archive, 'node-v26.15.1-win-arm64.zip');
  const intelOnlyOlder = index.map((rel) => (
    rel.version === 'v26.15.1' ? { ...rel, files: rel.files.filter((name) => name !== 'osx-x64-tar') } : rel
  ));
  assert.equal(pickNodeRelease(intelOnlyOlder, { platform: 'darwin', arch: 'x64' }).version, 'v24.24.0');
  assert.throws(() => pickNodeRelease(index, { platform: 'linux', arch: 'ppc64' }), /linux ppc64/);
  assert.throws(() => pickNodeRelease([{ version: 'v18.20.0', lts: 'Hydrogen', files: ['osx-x64-tar'] }], { platform: 'darwin', arch: 'x64' }), /20\+/);
  assert.throws(() => pickNodeRelease('nope', { platform: 'darwin', arch: 'arm64' }), /index/);
});

test('SHA-256 lines from nodejs.org are read strictly', () => {
  const sums = parseSha256Sums(`${'aa'.repeat(32)}  node-v26.15.1-darwin-arm64.tar.gz\n${'bb'.repeat(32)} *SHASUMS256.txt\n`);
  assert.equal(sums['node-v26.15.1-darwin-arm64.tar.gz'], 'aa'.repeat(32));
  assert.equal(expectedHash('node-v26.15.1-win-x64.zip', `${'cc'.repeat(32)}  node-v26.15.1-win-x64.zip\n`), 'cc'.repeat(32));
  assert.throws(() => expectedHash('node-v26.15.1-win-x64.zip', `${'aa'.repeat(32)}  other.zip\n`), /SHA-256/);
  assert.throws(() => expectedHash('node-v26.15.1-win-x64.zip', 'not-a-hash  node-v26.15.1-win-x64.zip\n'), /SHA-256/);
});

test('Node downloads stay on nodejs.org and must match SHA-256', async (t) => {
  const dir = tempDir(t);
  const payload = Buffer.from('official-node');
  const hash = crypto.createHash('sha256').update(payload).digest('hex');
  const dest = path.join(dir, 'node.tar.gz');
  const fetchImpl = async (url) => {
    if (!String(url).startsWith('https://nodejs.org/dist/')) throw new Error(`should not fetch ${url}`);
    return jsonResponse(payload);
  };
  await downloadVerifiedArchive(
    'https://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz',
    dest,
    hash,
    { fetchImpl },
  );
  assert.equal(fs.readFileSync(dest, 'utf8'), 'official-node');
  await assert.rejects(() => downloadVerifiedArchive(
    'https://evil.example/node-v26.15.1-darwin-arm64.tar.gz',
    path.join(dir, 'bad.tar.gz'),
    hash,
    { fetchImpl },
  ), /nodejs\.org|https/);
  await assert.rejects(() => downloadVerifiedArchive(
    'http://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz',
    path.join(dir, 'http.tar.gz'),
    hash,
    { fetchImpl },
  ), /https/);
  await assert.rejects(() => downloadVerifiedArchive(
    'https://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz',
    path.join(dir, 'mismatch.tar.gz'),
    '00'.repeat(32),
    { fetchImpl },
  ), /SHA-256/);
  assert.equal(fs.existsSync(path.join(dir, 'mismatch.tar.gz')), false);
});

test('install refuses a checksum mismatch and never unpacks it', async (t) => {
  const dir = tempDir(t);
  const dest = path.join(dir, 'node');
  const payload = Buffer.from('tampered-node');
  const archive = 'node-v26.15.1-linux-x64.tar.gz';
  let unpacked = false;
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href === 'https://nodejs.org/dist/index.json') {
      return jsonResponse([{ version: 'v26.15.1', lts: 'Lithium', files: ['linux-x64'] }]);
    }
    if (href.endsWith('/SHASUMS256.txt')) {
      return jsonResponse(`${'ab'.repeat(32)}  ${archive}\n`);
    }
    if (href.endsWith(`/${archive}`)) return jsonResponse(payload);
    throw new Error(`unexpected ${href}`);
  };
  await assert.rejects(() => installBundledNode({
    fetchImpl,
    dest,
    platform: 'linux',
    arch: 'x64',
    extractImpl: async () => { unpacked = true; },
  }), /SHA-256/);
  assert.equal(unpacked, false);
  assert.equal(fs.existsSync(bundledNodePath(dest, 'linux')), false);
});

test('install unpacks a verified archive into the Fleet Node directory', async (t) => {
  const dir = tempDir(t);
  const dest = path.join(dir, 'node');
  const payload = Buffer.from('official-linux-node');
  const hash = crypto.createHash('sha256').update(payload).digest('hex');
  const archive = 'node-v26.15.1-linux-x64.tar.gz';
  const fetched = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    fetched.push(href);
    if (href === 'https://nodejs.org/dist/index.json') {
      return jsonResponse(index);
    }
    if (href === 'https://nodejs.org/dist/v26.15.1/SHASUMS256.txt') {
      return jsonResponse(`${hash}  ${archive}\n`);
    }
    if (href === `https://nodejs.org/dist/v26.15.1/${archive}`) return jsonResponse(payload);
    throw new Error(`unexpected ${href}`);
  };
  const result = await installBundledNode({
    fetchImpl,
    dest,
    platform: 'linux',
    arch: 'x64',
    extractImpl: async (_archive, unpackDir) => {
      const root = path.join(unpackDir, 'node-v26.15.1-linux-x64', 'bin');
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'node'), 'fake-node');
    },
  });
  assert.equal(result.updated, true);
  assert.equal(result.version, 'v26.15.1');
  assert.equal(fs.readFileSync(bundledNodePath(dest, 'linux'), 'utf8'), 'fake-node');
  assert.equal(fs.readFileSync(path.join(dest, 'VERSION'), 'utf8').trim(), 'v26.15.1');
  assert.deepEqual(fetched, [
    'https://nodejs.org/dist/index.json',
    'https://nodejs.org/dist/v26.15.1/SHASUMS256.txt',
    'https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-x64.tar.gz',
  ]);
});

test('resolve-node.sh keeps PATH Node when it is already suitable', () => {
  const resolved = spawnSync('bash', [new URL('../scripts/resolve-node.sh', import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.equal(resolved.stdout.trim(), spawnSync('bash', ['-lc', 'command -v node'], { encoding: 'utf8' }).stdout.trim());
});
