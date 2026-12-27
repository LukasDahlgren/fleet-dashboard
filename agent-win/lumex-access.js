'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Resolver } = require('node:dns').promises;

const KEY_FILE = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Lumex', 'web-share', 'shared-auth', 'management-key.txt');
const MODES = ['tailscale', 'public'];

/** Who can reach Lumex Browser Access, from its gateway: 'tailscale', 'public', or null when it can't say. */
function readAccessMode({ port = 47103, keyFile = KEY_FILE } = {}) {
  return new Promise((resolve) => {
    let key;
    try {
      key = fs.readFileSync(keyFile, 'utf8').replace(/^\uFEFF/, '').trim();
    } catch {
      return resolve(null);
    }
    const req = http.get({ host: '127.0.0.1', port, path: '/health', headers: { 'x-lumex-management-key': key }, agent: false, timeout: 2000 }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('error', () => resolve(null));
      res.on('end', () => {
        try {
          const { accessMode } = JSON.parse(raw);
          resolve(MODES.includes(accessMode) ? accessMode : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

const isTailscaleIp = (ip) => {
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
};

/** The web address as its own name server has it now, without waiting for caches. */
async function lookUp(host) {
  const resolver = new Resolver({ timeout: 2000, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const [ns] = await resolver.resolveNs(host.split('.').slice(-2).join('.'));
  resolver.setServers(await resolver.resolve4(ns));
  return (await resolver.resolve4(host))[0];
}

/**
 * Asks the running Lumex to change the mode, then checks that the gateway and the web address followed.
 * Lumex does the change, so there is one place that knows how.
 */
async function setAccessMode(mode, { askLumex, host, readMode = readAccessMode, resolveHost = lookUp, wait = 500, tries = 30 }) {
  if (!MODES.includes(mode)) return { ok: false, error: 'Access must be "tailscale" or "public".' };
  if (!(await readMode())) return { ok: false, error: "Lumex's gateway can't limit access yet. Update it on the PC first." };
  askLumex(mode);
  const label = mode === 'public' ? 'public, with the password' : 'Tailscale only';
  let changed = false;
  for (let i = 0; i < tries; i += 1) {
    await new Promise((r) => setTimeout(r, wait));
    changed = changed || (await readMode()) === mode;
    if (!changed) continue;
    const ip = await resolveHost(host).catch(() => null);
    if (ip && isTailscaleIp(ip) === (mode === 'tailscale')) {
      return { ok: true, accessMode: mode, message: `Lumex is now ${label}. Devices can take a couple of minutes to notice.` };
    }
  }
  return changed
    // Cloudflare often needs about a minute, longer than this waits, so this is not a failure yet.
    ? { ok: true, accessMode: mode, message: `Lumex is now ${label}. Its web address is still moving. If it doesn't open in a few minutes, check Sharing in Lumex on the PC.` }
    : { ok: false, error: "Lumex didn't change who can connect. Check Sharing in Lumex on the PC." };
}

module.exports = { readAccessMode, setAccessMode };
