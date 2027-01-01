import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions,
  downloadVerifiedAsset,
  expectedHash,
  installOrUpdateMac,
  parseSha256Sums,
  pickAsset,
  versionFromTag,
} from '../hub/tailremote.mjs';
import {
  applySavedScreens,
  canEnableScreen,
  dnsNameForMachine,
  loadSavedScreens,
  saveScreen,
  screenUrlFromDns,
} from '../hub/screen-setup.mjs';
import tailremoteWin from '../agent-win/tailremote.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-tailremote-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonResponse(body, status = 200) {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    arrayBuffer: async () => buf,
  };
}

test('TailRemote hashes, versions and GitHub assets are read strictly', () => {
  const sums = parseSha256Sums('aa'.repeat(32) + '  TailRemote-arm64.zip\n' + 'bb'.repeat(32) + ' *SHA256SUMS.txt\n');
  assert.equal(sums['TailRemote-arm64.zip'], 'aa'.repeat(32));
  assert.equal(expectedHash('TailRemote-arm64.zip', { sumsText: `${'aa'.repeat(32)} TailRemote-arm64.zip\n` }), 'aa'.repeat(32));
  assert.equal(expectedHash('setup.exe', { sidecarText: `${'cc'.repeat(32)} setup.exe\n` }), 'cc'.repeat(32));
  assert.equal(expectedHash('setup.exe', { digest: `sha256:${'dd'.repeat(32)}` }), 'dd'.repeat(32));
  assert.throws(() => expectedHash('setup.exe', { sumsText: `${'aa'.repeat(32)} setup.exe\n`, digest: `sha256:${'bb'.repeat(32)}` }), /digest/);
  assert.equal(versionFromTag('v2.6.1'), '2.6.1');
  assert.ok(compareVersions('2.6.1', '2.5.1') > 0);
  assert.equal(compareVersions('2.6.1', '2.6.1'), 0);
  assert.equal(pickAsset([{ name: 'TailRemote-arm64.zip' }], ['TailRemote-arm64.zip']).name, 'TailRemote-arm64.zip');
  assert.equal(tailremoteWin.expectedHash('x', { digest: `sha256:${'ee'.repeat(32)}` }), 'ee'.repeat(32));
});

test('TailRemote downloads stay on GitHub and must match SHA-256', async (t) => {
  const dir = tempDir(t);
  const payload = Buffer.from('official-tailremote');
  const hash = crypto.createHash('sha256').update(payload).digest('hex');
  const dest = path.join(dir, 'TailRemote-arm64.zip');
  const fetchImpl = async (url) => {
    if (String(url).includes('evil')) throw new Error('should not fetch');
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => payload,
    };
  };
  await downloadVerifiedAsset(
    { name: 'TailRemote-arm64.zip', browser_download_url: 'https://github.com/LewisOrton/tailremote/releases/download/v2.6.1/TailRemote-arm64.zip', digest: `sha256:${hash}` },
    [],
    dest,
    { fetchImpl, sumsText: `${hash} TailRemote-arm64.zip\n` },
  );
  assert.equal(fs.readFileSync(dest, 'utf8'), 'official-tailremote');
  await assert.rejects(() => downloadVerifiedAsset(
    { name: 'TailRemote-arm64.zip', browser_download_url: 'https://evil.example/TailRemote-arm64.zip', digest: `sha256:${hash}` },
    [],
    path.join(dir, 'bad.zip'),
    { fetchImpl, sumsText: `${hash} TailRemote-arm64.zip\n` },
  ), /GitHub|https/);
  await assert.rejects(() => downloadVerifiedAsset(
    { name: 'TailRemote-arm64.zip', browser_download_url: 'https://github.com/LewisOrton/tailremote/releases/download/v2.6.1/TailRemote-arm64.zip', digest: `sha256:${'00'.repeat(32)}` },
    [],
    path.join(dir, 'mismatch.zip'),
    { fetchImpl, sumsText: `${'00'.repeat(32)} TailRemote-arm64.zip\n` },
  ), /SHA-256/);
});

test('Mac TailRemote install is refused off macOS, and a current install is left in place', async (t) => {
  await assert.rejects(() => installOrUpdateMac({ platform: 'linux', arch: 'arm64' }), /macOS/);
  await assert.rejects(() => tailremoteWin.installOrUpdateWindows({ platform: 'linux' }), /Windows/);
  const dir = tempDir(t);
  const app = path.join(dir, 'TailRemote.app', 'Contents');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'Info.plist'), 'plist');
  const opened = [];
  const result = await installOrUpdateMac({
    platform: 'darwin',
    arch: 'arm64',
    applicationsDir: dir,
    fetchImpl: async () => jsonResponse({ tag_name: 'v2.6.1', assets: [{ name: 'TailRemote-arm64.zip' }] }),
    run: async (cmd, args) => {
      if (String(cmd).endsWith('plutil')) return { ok: true, stdout: '2.6.1\n', stderr: '' };
      opened.push([cmd, ...args]);
      return { ok: true, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.updated, false);
  assert.equal(result.version, '2.6.1');
  assert.equal(opened.some(([cmd]) => String(cmd).endsWith('open')), true);
});

test('saved Screen URLs fill in only when config has none, and phone allowlists stay in config', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'screen.json');
  assert.equal(screenUrlFromDns('Mac.Your-Tailnet.ts.net.'), 'https://mac.your-tailnet.ts.net:7443');
  assert.throws(() => screenUrlFromDns('https://mac.ts.net'), /Tailscale name/);
  saveScreen(file, 'mac', 'https://mac.your-tailnet.ts.net:7443');
  const saved = loadSavedScreens(file);
  const machines = [
    { id: 'mac', type: 'local-mac' },
    { id: 'pc', type: 'remote-win', remote: { url: 'https://pc.example.ts.net:7443', phone: { devices: ['100.64.0.2'] } } },
  ];
  applySavedScreens(machines, saved);
  assert.equal(machines[0].remote.url, 'https://mac.your-tailnet.ts.net:7443');
  assert.equal(machines[1].remote.url, 'https://pc.example.ts.net:7443');
  assert.deepEqual(machines[1].remote.phone.devices, ['100.64.0.2']);
  assert.equal(canEnableScreen({ type: 'local-mac' }), true);
  assert.equal(canEnableScreen({ type: 'remote-mac' }), false);
  assert.equal(dnsNameForMachine({ type: 'local-mac' }, { list: [{ isSelf: true, dnsName: 'mac.example.ts.net' }] }), 'mac.example.ts.net');
});
