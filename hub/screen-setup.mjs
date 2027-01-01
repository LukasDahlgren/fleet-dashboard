// Turns Screen on: remember the TailRemote page for a machine, without weakening phone allowlists.
import fs from 'node:fs';
import path from 'node:path';

const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;

export function screenUrlFromDns(dnsName) {
  const host = String(dnsName || '').trim().replace(/\.$/, '').toLowerCase();
  if (!HOST_RE.test(host) || host.includes('..') || host.includes(':')) {
    throw new Error('TailRemote needs this machine\'s Tailscale name.');
  }
  return `https://${host}:7443`;
}

export function loadSavedScreens(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function saveScreen(file, id, url) {
  const saved = loadSavedScreens(file);
  saved[id] = { url };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);
}

/** Fill in a saved TailRemote URL when config.json does not already have one. */
export function applySavedScreens(machines, saved) {
  for (const machine of machines) {
    const url = saved?.[machine.id]?.url;
    if (!url || machine.remote?.url) continue;
    machine.remote = { ...(machine.remote || {}), url };
  }
}

export function dnsNameForMachine(machine, peers) {
  if (machine?.dnsName) return String(machine.dnsName).replace(/\.$/, '');
  if (machine?.type === 'local-mac') return peers?.list?.find((p) => p.isSelf)?.dnsName || '';
  const ip = machine?.tailscaleIp || hostIp(machine?.agentUrl);
  return (ip && peers?.byIp?.get(ip)?.dnsName) || '';
}

function hostIp(agentUrl) {
  try { return new URL(agentUrl).hostname; } catch { return ''; }
}

export function canEnableScreen(machine) {
  return machine?.type === 'local-mac' || machine?.type === 'remote-win' || machine?.type === 'remote-mac';
}
