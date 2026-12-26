import dgram from 'node:dgram';
import os from 'node:os';

const MAC_RE = /^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/;

export function normalizeMac(mac) {
  const trimmed = String(mac || '').trim();
  if (!MAC_RE.test(trimmed)) {
    throw new Error(`Invalid MAC address: ${trimmed}`);
  }
  return trimmed.toUpperCase().replace(/-/g, ':');
}

export function buildMagicPacket(mac) {
  const clean = normalizeMac(mac);
  const macBytes = Buffer.from(clean.split(':').map((hex) => parseInt(hex, 16)));
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

function getLanBroadcastAddresses() {
  const targets = new Set();
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal || !info.address || !info.netmask) continue;
      // Skip Tailscale CGNAT (100.64.0.0/10) and link-local (169.254.0.0/16)
      if (info.address.startsWith('100.') || info.address.startsWith('169.254.')) continue;
      const ipParts = info.address.split('.').map(Number);
      const maskParts = info.netmask.split('.').map(Number);
      if (ipParts.length !== 4 || maskParts.length !== 4) continue;
      const bcast = ipParts.map((octet, idx) => (octet | (~maskParts[idx] & 0xff))).join('.');
      targets.add(bcast);
    }
  }
  targets.add('255.255.255.255');
  return [...targets];
}

export async function sendWakeOnLan(mac, { port = 9, broadcastAddresses, dryRun = process.env.FLEET_WOL_DRY_RUN === '1' } = {}) {
  const cleanMac = normalizeMac(mac);
  const packet = buildMagicPacket(cleanMac);
  if (dryRun) {
    return { ok: true, mac: cleanMac, targets: ['dry-run'], dryRun: true };
  }
  const targets = broadcastAddresses?.length ? broadcastAddresses : getLanBroadcastAddresses();

  const socket = dgram.createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });

    const sent = [];
    const errors = [];
    for (const target of targets) {
      try {
        await new Promise((resolve, reject) => {
          socket.send(packet, 0, packet.length, port, target, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        sent.push(`${target}:${port}`);
      } catch (err) {
        errors.push(`${target}:${port} (${err.code || err.message})`);
      }
    }
    if (!sent.length) {
      throw new Error(`WOL send failed on all targets: ${errors.join(', ')}`);
    }

    return { ok: true, mac: cleanMac, targets: sent };
  } finally {
    try {
      socket.close();
    } catch {
      // ignore close errors
    }
  }
}
