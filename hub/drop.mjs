import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const SECRET_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
export const DEFAULT_MAX_TOTAL_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
export const MAX_TEXT_BYTES = 256 * 1024; // 256 KB
export const MAX_SECRET_BYTES = 16 * 1024; // 16 KB
export const MAX_PENDING_SECRETS = 50;
const URL_RE = /^https?:\/\/\S+$/i;

// Only raster formats safe for inline browser preview; SVG/HTML/JS are always forced download.
const SAFE_INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp']);

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.zip': 'application/zip',
};

export function sanitizeFileName(raw) {
  let decoded = String(raw || '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw if malformed percent-encoding
  }
  const base = path.basename(decoded.replace(/\\/g, '/'));
  const clean = base
    .replace(/[\r\n\t\x00-\x1f\x7f"]/g, '')
    .replace(/[<>:|?*]/g, '_')
    .trim()
    .slice(0, 180);
  if (!clean || clean === '.' || clean === '..') return 'file.bin';
  return clean;
}

export function inferMimeType(fileName, headerMime) {
  let cleanHeader = String(headerMime || '').split(';')[0].trim().toLowerCase();
  if (cleanHeader === 'image/jpg') cleanHeader = 'image/jpeg';
  if (cleanHeader && cleanHeader !== 'application/octet-stream') return cleanHeader;
  const ext = path.extname(fileName).toLowerCase();
  return EXT_TO_MIME[ext] || 'application/octet-stream';
}

export function isInlineSafeImage(mimeType) {
  const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return SAFE_INLINE_IMAGES.has(clean === 'image/jpg' ? 'image/jpeg' : clean);
}

const VALID_DEVICE_KINDS = new Set(['mac', 'pc', 'phone', 'tablet', 'device']);
const RESERVED_DEVICE_IDS = new Set(['all', 'pinned', 'me']);
const DEVICE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function normalizeDeviceKind(raw, fallback = 'device') {
  const kind = String(raw || '').trim().toLowerCase();
  return VALID_DEVICE_KINDS.has(kind) ? kind : fallback;
}

export function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return null;
  if (ip.includes(',')) ip = ip.split(',')[0].trim();
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip || null;
}

/**
 * Extracts the peer IP appended by our trusted loopback reverse proxy (tailscale serve).
 * Always uses the RIGHTMOST entry in X-Forwarded-For so a client cannot spoof an earlier entry.
 */
export function normalizeForwardedIp(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const parts = text.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  return normalizeIp(parts[parts.length - 1]);
}

export function isLoopbackIp(ip) {
  const clean = normalizeIp(ip);
  return clean === '127.0.0.1' || clean === '::1';
}

export function isTailscaleIp(ip) {
  const clean = normalizeIp(ip);
  if (!clean) return false;
  if (clean.startsWith('fd7a:115c:a1e0:')) return true;
  const m = clean.match(/^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const b = Number(m[1]);
  return b >= 64 && b <= 127;
}

function extractTailscaleIpFromUrl(urlStr) {
  if (!urlStr) return null;
  try {
    const host = new URL(urlStr).hostname;
    return isTailscaleIp(host) ? host : null;
  } catch {
    return null;
  }
}

export function slugifyDeviceId(name) {
  const base = String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!base || RESERVED_DEVICE_IDS.has(base)) return 'device';
  return base;
}

export function buildDropTargets(config) {
  if (Array.isArray(config?.drop?.targets) && config.drop.targets.length > 0) {
    const out = [{ id: 'all', name: 'All', kind: 'all' }];
    const seen = new Set(['all']);
    for (const t of config.drop.targets) {
      const id = String(t?.id || '').trim();
      if (!id || seen.has(id) || RESERVED_DEVICE_IDS.has(id)) continue;
      seen.add(id);
      const entry = {
        id,
        name: String(t.name || id),
        kind: normalizeDeviceKind(t.kind, 'device'),
      };
      if (t.tailscaleIp) entry.tailscaleIp = normalizeIp(t.tailscaleIp);
      if (t.dnsName) entry.dnsName = String(t.dnsName).replace(/\.$/, '').toLowerCase();
      out.push(entry);
    }
    return out;
  }

  const out = [{ id: 'all', name: 'All', kind: 'all' }];
  const seen = new Set(['all']);
  const extraDevices = Array.isArray(config?.drop?.devices)
    ? config.drop.devices
    : [{ id: 'iphone', name: 'iPhone', kind: 'phone' }];
  for (const d of extraDevices) {
    const id = String(d?.id || '').trim();
    if (!id || seen.has(id) || RESERVED_DEVICE_IDS.has(id)) continue;
    seen.add(id);
    const entry = {
      id,
      name: String(d.name || id),
      kind: normalizeDeviceKind(d.kind, 'device'),
    };
    if (d.tailscaleIp) entry.tailscaleIp = normalizeIp(d.tailscaleIp);
    if (d.dnsName) entry.dnsName = String(d.dnsName).replace(/\.$/, '').toLowerCase();
    out.push(entry);
  }
  for (const m of config?.machines || []) {
    const id = String(m?.id || '').trim();
    if (!id || seen.has(id) || RESERVED_DEVICE_IDS.has(id)) continue;
    seen.add(id);
    const entry = {
      id,
      name: String(m.name || id),
      kind: m.type === 'remote-win' ? 'pc' : 'mac',
    };
    const tsIp = normalizeIp(m.tailscaleIp) || extractTailscaleIpFromUrl(m.agentUrl);
    if (tsIp) entry.tailscaleIp = tsIp;
    if (m.dnsName) entry.dnsName = String(m.dnsName).replace(/\.$/, '').toLowerCase();
    out.push(entry);
  }
  return out;
}

function dnsLabelOf(dnsName) {
  const clean = String(dnsName || '').replace(/\.$/, '').trim().toLowerCase();
  if (!clean) return '';
  return clean.split('.')[0] || '';
}

function osToDeviceKind(osName, dnsName = '', hostName = '') {
  const os = String(osName || '').toLowerCase();
  const hint = `${dnsName} ${hostName}`.toLowerCase();
  if (os === 'ios') return hint.includes('ipad') ? 'tablet' : 'phone';
  if (os === 'android') return hint.includes('tab') ? 'tablet' : 'phone';
  if (os === 'macos') return 'mac';
  if (os === 'windows') return 'pc';
  return 'device';
}

/** The name Tailscale shows. The OS hostname does not follow renames made in Tailscale. */
function friendlyPeerName(peer) {
  return dnsLabelOf(peer?.dnsName) || String(peer?.hostName || '').trim() || 'Device';
}

/** Tailscale writes year 1 for "no time". */
function tailscaleTime(raw) {
  return Date.parse(raw) > 0 ? raw : null;
}

export function parseTailscaleStatus(rawJson) {
  const byIp = new Map();
  const list = [];
  let parsed = rawJson;
  if (typeof rawJson === 'string') {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return { byIp, list };
    }
  }
  if (!parsed || typeof parsed !== 'object') return { byIp, list };

  const addPeer = (node, isSelf) => {
    if (!node || typeof node !== 'object') return;
    const rawIps = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs : [];
    const ips = rawIps.map(normalizeIp).filter(Boolean);
    const ipv4 = ips.find((ip) => !ip.includes(':')) || ips[0] || null;
    const dnsName = String(node.DNSName || '').replace(/\.$/, '').toLowerCase() || null;
    const hostName = String(node.HostName || '').trim() || null;
    const os = String(node.OS || '').trim() || null;
    const info = {
      isSelf: Boolean(isSelf),
      hostName,
      dnsName,
      dnsLabel: dnsLabelOf(dnsName),
      os,
      kind: osToDeviceKind(os, dnsName || '', hostName || ''),
      ips,
      tailscaleIp: ipv4,
      suggestedName: friendlyPeerName({ hostName, dnsName }),
      online: Boolean(node.Online),
      lastSeen: tailscaleTime(node.LastSeen),
      keyExpiry: tailscaleTime(node.KeyExpiry),
    };
    list.push(info);
    for (const ip of ips) {
      byIp.set(ip, info);
    }
  };

  addPeer(parsed.Self, true);
  if (parsed.Peer && typeof parsed.Peer === 'object') {
    for (const peer of Object.values(parsed.Peer)) addPeer(peer, false);
  }
  return { byIp, list };
}

export function detectClientDevice({
  remoteAddress,
  forwardedFor,
  targets = [],
  localMacId = null,
  tailscalePeers = null,
}) {
  const remote = normalizeIp(remoteAddress);
  const remoteIsLoopback = isLoopbackIp(remote);
  const fwd = remoteIsLoopback ? normalizeForwardedIp(forwardedFor) : null;
  const clientIp = fwd || remote;

  const devices = targets.filter((t) => t && t.id && t.id !== 'all');
  const hasLocalMac = Boolean(localMacId && devices.some((d) => d.id === localMacId));

  // Direct loopback without X-Forwarded-For -> local Hub Mac
  if (remoteIsLoopback && !fwd) {
    return { detectedDeviceId: hasLocalMac ? localMacId : null, detectedClient: null };
  }
  if (isLoopbackIp(clientIp)) {
    return { detectedDeviceId: hasLocalMac ? localMacId : null, detectedClient: null };
  }
  if (!clientIp) {
    return { detectedDeviceId: null, detectedClient: null };
  }

  // 1. Exact Tailscale/IP match against registered or configured devices
  const byIpMatch = devices.find((d) => d.tailscaleIp && normalizeIp(d.tailscaleIp) === clientIp);
  if (byIpMatch) {
    return {
      detectedDeviceId: byIpMatch.id,
      detectedClient: { ip: clientIp, dnsName: byIpMatch.dnsName || null, suggestedName: byIpMatch.name, kind: byIpMatch.kind || 'device' },
    };
  }

  // 2. Match via Tailscale peer info (if available)
  const peer = tailscalePeers?.byIp?.get(clientIp) || null;
  if (!peer) {
    return {
      detectedDeviceId: null,
      detectedClient: isTailscaleIp(clientIp) ? { ip: clientIp, dnsName: null, suggestedName: null, kind: 'device' } : null,
    };
  }

  const clientHint = {
    ip: peer.tailscaleIp || clientIp,
    dnsName: peer.dnsName || null,
    suggestedName: friendlyPeerName(peer),
    kind: peer.kind || 'device',
  };

  if (peer.isSelf) {
    return { detectedDeviceId: hasLocalMac ? localMacId : null, detectedClient: clientHint };
  }

  // 2a. Match IPv6 (or alternate Tailscale IP) of a device bound by its IPv4 Tailscale IP
  const peerIpSet = new Set(peer.ips || [clientIp]);
  const byPeerIp = devices.find((d) => d.tailscaleIp && peerIpSet.has(normalizeIp(d.tailscaleIp)));
  if (byPeerIp) {
    return { detectedDeviceId: byPeerIp.id, detectedClient: clientHint };
  }

  // 2b. Match by exact dnsName or (for unbound entries) exact dnsLabel / hostName
  const peerDns = peer.dnsName ? peer.dnsName.toLowerCase() : '';
  const peerLabel = peer.dnsLabel || '';
  const peerHost = (peer.hostName || '').toLowerCase();

  const byDns = devices.find((d) => {
    if (d.tailscaleIp && !peerIpSet.has(normalizeIp(d.tailscaleIp))) return false;
    const dDns = String(d.dnsName || '').replace(/\.$/, '').toLowerCase();
    if (peerDns && dDns && dDns === peerDns) return true;
    if (dDns) return false;
    const dId = d.id.toLowerCase();
    const dName = d.name.toLowerCase();
    if (peerLabel && (peerLabel === dId || peerLabel === `${dId}-tailscale`)) return true;
    if (peerHost && peerHost !== 'localhost' && (peerHost === dId || peerHost === dName)) return true;
    return false;
  });
  if (byDns) {
    return { detectedDeviceId: byDns.id, detectedClient: clientHint };
  }

  return { detectedDeviceId: null, detectedClient: clientHint };
}

export function isSentDropItem(item, viewerDeviceId) {
  if (!item || !viewerDeviceId) return false;
  return item.fromDeviceId === viewerDeviceId;
}

export function isInboxDropItem(item, viewerDeviceId) {
  if (!item || !viewerDeviceId) return false;
  if (item.fromDeviceId === viewerDeviceId) return false;
  return item.target === viewerDeviceId || item.target === 'all';
}

export function canViewDropItem(item, viewerDeviceId) {
  if (!item || !viewerDeviceId) return false;
  return item.target === viewerDeviceId || item.target === 'all' || item.fromDeviceId === viewerDeviceId;
}

export function canDeleteDropItem(item, viewerDeviceId) {
  if (!item || !viewerDeviceId) return false;
  return canViewDropItem(item, viewerDeviceId);
}

function makeId() {
  return `drp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

/** Streams an upload to `finalPath` within the size limits and returns its size. Leaves nothing behind on failure. */
export async function saveUpload(stream, finalPath, { maxFileBytes = DEFAULT_MAX_FILE_BYTES, availableQuota = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const partPath = `${finalPath}.part`;
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      if (bytes > maxFileBytes) {
        cb(Object.assign(new Error('File exceeds maximum size limit.'), { status: 413 }));
        return;
      }
      if (bytes > availableQuota) {
        cb(Object.assign(new Error('Drop storage quota exceeded. Delete old items first.'), { status: 507 }));
        return;
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(stream, limiter, fs.createWriteStream(partPath, { mode: 0o600 }));
    if (bytes === 0) {
      throw Object.assign(new Error('File is empty.'), { status: 400 });
    }
    fs.renameSync(partPath, finalPath);
  } catch (err) {
    try {
      fs.unlinkSync(partPath);
    } catch {
      // ignore
    }
    throw err;
  }
  return bytes;
}

export function createDropStore({
  dataDir,
  targets: baseTargets = [],
  defaultTtlMs = DEFAULT_TTL_MS,
  secretTtlMs = SECRET_TTL_MS,
  maxPendingSecrets = MAX_PENDING_SECRETS,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
}) {
  const filesDir = path.join(dataDir, 'files');
  const thumbsDir = path.join(dataDir, '.thumbs');
  const indexPath = path.join(dataDir, 'items.json');
  const devicesPath = path.join(dataDir, 'devices.json');
  const seededDevices = baseTargets
    .filter((t) => t && t.id && t.id !== 'all')
    .map((t) => ({
      id: String(t.id),
      name: String(t.name || t.id),
      kind: normalizeDeviceKind(t.kind, 'device'),
      ...(t.tailscaleIp ? { tailscaleIp: normalizeIp(t.tailscaleIp) } : {}),
      ...(t.dnsName ? { dnsName: String(t.dnsName).replace(/\.$/, '').toLowerCase() } : {}),
      builtIn: true,
    }));
  const seededIds = new Set(seededDevices.map((d) => d.id));
  const listeners = new Set();

  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700);
    fs.chmodSync(filesDir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }

  let items = loadIndex();
  let customDevices = loadDevices();
  let cachedTargets = null;
  let nextExpiryAt = Infinity;
  // In-memory only: secret text is never written to items.json or any file.
  const secrets = new Map(); // id -> { meta, text, timer }

  function recomputeNextExpiry() {
    let min = Infinity;
    for (const it of items) {
      if (!it.pinned && typeof it.expiresAt === 'number' && it.expiresAt < min) {
        min = it.expiresAt;
      }
    }
    for (const entry of secrets.values()) {
      if (typeof entry.meta.expiresAt === 'number' && entry.meta.expiresAt < min) {
        min = entry.meta.expiresAt;
      }
    }
    nextExpiryAt = min;
  }

  function publicSecretMeta(meta) {
    return { ...meta, text: null, fileName: null, mimeType: null, size: null, pinned: false };
  }

  function clearSecretEntry(id) {
    const entry = secrets.get(id);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    secrets.delete(id);
    recomputeNextExpiry();
    return true;
  }

  function loadIndex() {
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (raw && Array.isArray(raw.items)) {
        return raw.items.filter((it) => it && typeof it.id === 'string');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error('[drop] Could not read items.json, starting clean:', err.message);
      }
    }
    return [];
  }

  function loadDevices() {
    try {
      const raw = JSON.parse(fs.readFileSync(devicesPath, 'utf8'));
      if (raw && Array.isArray(raw.devices)) {
        return raw.devices
          .filter((d) => d && typeof d.id === 'string' && DEVICE_ID_RE.test(d.id) && !RESERVED_DEVICE_IDS.has(d.id))
          .map((d) => ({
            id: d.id,
            name: String(d.name || d.id).replace(/[\r\n\t\x00-\x1f]/g, '').trim().slice(0, 48) || d.id,
            kind: normalizeDeviceKind(d.kind, 'device'),
            ...(d.tailscaleIp ? { tailscaleIp: normalizeIp(d.tailscaleIp) } : {}),
            ...(d.dnsName ? { dnsName: String(d.dnsName).replace(/\.$/, '').toLowerCase() } : {}),
          }));
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error('[drop] Could not read devices.json, starting clean:', err.message);
      }
    }
    return [];
  }

  function saveIndex() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 2), 'utf8');
    fs.renameSync(tmp, indexPath);
  }

  function saveDevices() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${devicesPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, devices: customDevices }, null, 2), 'utf8');
    fs.renameSync(tmp, devicesPath);
  }

  function getTargets() {
    if (cachedTargets) return cachedTargets;
    const byId = new Map();
    const order = [];
    for (const d of seededDevices) {
      const copy = { id: d.id, name: d.name, kind: d.kind };
      if (d.tailscaleIp) copy.tailscaleIp = d.tailscaleIp;
      if (d.dnsName) copy.dnsName = d.dnsName;
      byId.set(d.id, copy);
      order.push(d.id);
    }
    for (const d of customDevices) {
      const existing = byId.get(d.id);
      if (existing) {
        existing.name = d.name;
        existing.kind = d.kind;
        if (d.tailscaleIp) existing.tailscaleIp = d.tailscaleIp;
        if (d.dnsName) existing.dnsName = d.dnsName;
      } else {
        const copy = { id: d.id, name: d.name, kind: d.kind };
        if (d.tailscaleIp) copy.tailscaleIp = d.tailscaleIp;
        if (d.dnsName) copy.dnsName = d.dnsName;
        byId.set(d.id, copy);
        order.push(d.id);
      }
    }
    const list = [
      Object.freeze({ id: 'all', name: 'All', kind: 'all' }),
      ...order.map((id) => Object.freeze(byId.get(id))),
    ];
    cachedTargets = Object.freeze(list);
    return cachedTargets;
  }

  function upsertDevice({ id: rawId, name: rawName, kind: rawKind, tailscaleIp, dnsName }) {
    const cleanName = String(rawName || '').replace(/[\r\n\t\x00-\x1f]/g, '').trim().slice(0, 48);
    if (!cleanName) {
      throw Object.assign(new Error('Device name cannot be empty.'), { status: 400 });
    }
    const cleanKind = normalizeDeviceKind(rawKind, 'device');
    const cleanIp = normalizeIp(tailscaleIp);
    const cleanDns = dnsName ? String(dnsName).replace(/\.$/, '').trim().toLowerCase() : null;

    const currentTargets = getTargets();
    const existingIds = new Set(currentTargets.map((t) => t.id));
    let id;
    if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
      id = String(rawId).trim().toLowerCase();
      if (!DEVICE_ID_RE.test(id) || RESERVED_DEVICE_IDS.has(id)) {
        throw Object.assign(new Error('Invalid device id.'), { status: 400 });
      }
    } else {
      const base = slugifyDeviceId(cleanName);
      id = base;
      let n = 2;
      while (existingIds.has(id)) {
        id = `${base}-${n}`;
        n += 1;
      }
    }

    // If binding a Tailscale IP to this device, remove that IP from any other custom device so IPs stay unique.
    if (cleanIp) {
      for (const d of customDevices) {
        if (d.id !== id && d.tailscaleIp === cleanIp) {
          delete d.tailscaleIp;
        }
      }
    }

    const idx = customDevices.findIndex((d) => d.id === id);
    const prev = idx >= 0 ? customDevices[idx] : null;
    const record = {
      id,
      name: cleanName,
      kind: cleanKind,
      ...(cleanIp ? { tailscaleIp: cleanIp } : prev?.tailscaleIp ? { tailscaleIp: prev.tailscaleIp } : {}),
      ...(cleanDns ? { dnsName: cleanDns } : prev?.dnsName ? { dnsName: prev.dnsName } : {}),
    };
    if (idx >= 0) customDevices[idx] = record;
    else customDevices.push(record);
    cachedTargets = null;

    // A device id that now points at another machine must not hand it secrets meant for the old one.
    const before = currentTargets.find((t) => t.id === id);
    const after = getTargets().find((t) => t.id === id);
    if (before && (before.tailscaleIp !== after.tailscaleIp || before.dnsName !== after.dnsName)) {
      for (const [secretId, entry] of [...secrets.entries()]) {
        if (entry.meta.target === id || entry.meta.fromDeviceId === id) clearSecretEntry(secretId);
      }
    }

    saveDevices();
    emitChange('devices');
    return getTargets().find((t) => t.id === id);
  }

  function removeDevice(id) {
    const cleanId = String(id || '').trim().toLowerCase();
    if (!cleanId || RESERVED_DEVICE_IDS.has(cleanId) || seededIds.has(cleanId)) {
      return false;
    }
    const idx = customDevices.findIndex((d) => d.id === cleanId);
    if (idx < 0) return false;
    customDevices.splice(idx, 1);
    cachedTargets = null;
    for (const [secretId, entry] of [...secrets.entries()]) {
      if (entry.meta.target === cleanId || entry.meta.fromDeviceId === cleanId) {
        clearSecretEntry(secretId);
      }
    }
    saveDevices();
    emitChange('devices');
    return true;
  }

  function emitChange(reason = 'update') {
    for (const fn of listeners) {
      try {
        fn(reason);
      } catch {
        // ignore broken listener
      }
    }
  }

  function filePathFor(id) {
    if (!/^drp_[0-9]+_[a-f0-9]+$/.test(id)) return null;
    return path.join(filesDir, id);
  }

  function thumbPathFor(id) {
    if (!/^drp_[0-9]+_[a-f0-9]+$/.test(id)) return null;
    return path.join(thumbsDir, `${id}.jpg`);
  }

  function removeBlob(id) {
    const fp = filePathFor(id);
    if (fp) {
      try {
        fs.unlinkSync(fp);
      } catch (err) {
        if (err?.code !== 'ENOENT') console.error(`[drop] unlink failed for ${id}:`, err.message);
      }
    }
    const tp = thumbPathFor(id);
    if (tp) {
      try {
        fs.unlinkSync(tp);
      } catch (err) {
        if (err?.code !== 'ENOENT') console.error(`[drop] thumb unlink failed for ${id}:`, err.message);
      }
    }
  }

  function sweepExpired(arg1, arg2) {
    let now = Date.now();
    let checkBlobs = false;
    if (typeof arg1 === 'number') {
      now = arg1;
      if (arg2 && typeof arg2 === 'object') checkBlobs = Boolean(arg2.checkBlobs);
    } else if (arg1 && typeof arg1 === 'object') {
      if (typeof arg1.now === 'number') now = arg1.now;
      checkBlobs = Boolean(arg1.checkBlobs);
    }
    if (!checkBlobs && now < nextExpiryAt) return 0;
    const kept = [];
    let removedItems = 0;
    let nextMin = Infinity;
    for (const it of items) {
      const expired = !it.pinned && typeof it.expiresAt === 'number' && it.expiresAt <= now;
      const missingBlob = checkBlobs && (it.kind === 'file' || it.kind === 'image') && !fs.existsSync(filePathFor(it.id) || '');
      if (expired || missingBlob) {
        removeBlob(it.id);
        removedItems += 1;
      } else {
        kept.push(it);
        if (!it.pinned && typeof it.expiresAt === 'number' && it.expiresAt < nextMin) {
          nextMin = it.expiresAt;
        }
      }
    }
    let removedSecrets = 0;
    for (const [secretId, entry] of [...secrets.entries()]) {
      if (typeof entry.meta.expiresAt === 'number' && entry.meta.expiresAt <= now) {
        if (entry.timer) clearTimeout(entry.timer);
        secrets.delete(secretId);
        removedSecrets += 1;
      } else if (typeof entry.meta.expiresAt === 'number' && entry.meta.expiresAt < nextMin) {
        nextMin = entry.meta.expiresAt;
      }
    }
    nextExpiryAt = nextMin;
    if (removedItems > 0) {
      items = kept;
      saveIndex();
    }
    if (removedItems > 0 || removedSecrets > 0) {
      emitChange('expire');
    }
    return removedItems + removedSecrets;
  }

  function normalizeTarget(raw) {
    const t = String(raw || 'all').trim();
    const valid = new Set(getTargets().map((x) => x.id));
    return valid.has(t) ? t : 'all';
  }

  function normalizeFrom(raw) {
    let text = String(raw || '').trim();
    try {
      text = decodeURIComponent(text);
    } catch {
      // keep raw
    }
    return text.replace(/[\r\n\t\x00-\x1f]/g, '').slice(0, 60) || 'Web';
  }

  function totalStoredBytes() {
    return items.reduce((sum, it) => sum + (Number.isFinite(it.size) ? it.size : 0), 0);
  }

  function sortDropItems(list) {
    return [...list].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.createdAt - a.createdAt);
  }

  function allPublicItems() {
    if (secrets.size === 0) return items;
    const secretMetas = [];
    for (const entry of secrets.values()) {
      secretMetas.push(publicSecretMeta(entry.meta));
    }
    return [...secretMetas, ...items];
  }

  function list({ target, viewerDeviceId, now = Date.now() } = {}) {
    sweepExpired(now);
    const scoped = viewerDeviceId !== undefined;
    if (scoped && !viewerDeviceId) {
      return {
        authorized: false,
        viewerDeviceId: null,
        targets: [],
        items: [],
        sent: [],
        stats: {
          count: 0,
          sentCount: 0,
          totalBytes: 0,
          maxTotalBytes,
        },
      };
    }
    const combined = allPublicItems();
    if (scoped) {
      const received = [];
      const sent = [];
      let visibleBytes = 0;
      for (const it of combined) {
        const isSent = isSentDropItem(it, viewerDeviceId);
        const isInbox = !isSent && (it.target === viewerDeviceId || it.target === 'all');
        if (isInbox) received.push(it);
        if (isSent) sent.push(it);
        if ((isInbox || isSent) && it.kind !== 'secret' && Number.isFinite(it.size)) {
          visibleBytes += it.size;
        }
      }
      return {
        authorized: true,
        viewerDeviceId,
        targets: getTargets(),
        items: sortDropItems(received),
        sent: sortDropItems(sent),
        stats: {
          count: received.length,
          sentCount: sent.length,
          totalBytes: visibleBytes,
          maxTotalBytes,
        },
      };
    }
    const filtered = target && target !== 'all'
      ? combined.filter((it) => it.target === target || it.target === 'all')
      : combined;
    return {
      authorized: true,
      targets: getTargets(),
      items: sortDropItems(filtered),
      sent: [],
      stats: {
        count: combined.length,
        sentCount: 0,
        totalBytes: totalStoredBytes(),
        maxTotalBytes,
      },
    };
  }

  function get(id, now = Date.now()) {
    sweepExpired(now);
    const secretEntry = secrets.get(id);
    if (secretEntry) return publicSecretMeta(secretEntry.meta);
    return items.find((it) => it.id === id) || null;
  }

  function addSecret({ text, target, from = 'Web', fromDeviceId = null, ttlMs = secretTtlMs, now = Date.now() }) {
    sweepExpired(now);
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw Object.assign(new Error('Secret text cannot be empty.'), { status: 400 });
    }
    const size = Buffer.byteLength(text, 'utf8');
    if (size > MAX_SECRET_BYTES) {
      throw Object.assign(new Error(`Secret exceeds ${Math.round(MAX_SECRET_BYTES / 1024)} KB limit.`), { status: 413 });
    }
    const targetId = typeof target === 'string' ? target.trim() : '';
    const validRecipients = new Set(getTargets().filter((x) => x.id !== 'all').map((x) => x.id));
    if (!targetId || targetId === 'all' || !validRecipients.has(targetId)) {
      throw Object.assign(new Error('Secrets require a specific registered recipient device.'), { status: 400 });
    }
    if (fromDeviceId && targetId === String(fromDeviceId)) {
      throw Object.assign(new Error('Cannot send a secret to the same device.'), { status: 400 });
    }
    if (secrets.size >= maxPendingSecrets) {
      throw Object.assign(new Error('Too many pending secrets. Wait for existing secrets to expire or be opened.'), { status: 429 });
    }

    const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : secretTtlMs;
    const id = makeId();
    const meta = {
      id,
      kind: 'secret',
      target: targetId,
      from: normalizeFrom(from),
      ...(fromDeviceId ? { fromDeviceId: String(fromDeviceId) } : {}),
      createdAt: now,
      expiresAt: now + effectiveTtl,
      pinned: false,
      text: null,
      fileName: null,
      mimeType: null,
      size: null,
    };
    const delayMs = Math.max(1, meta.expiresAt - Date.now());
    const timer = setTimeout(() => {
      if (secrets.has(id)) {
        secrets.delete(id);
        recomputeNextExpiry();
        emitChange('expire');
      }
    }, delayMs);
    timer.unref?.();

    secrets.set(id, { meta, text, timer });
    if (meta.expiresAt < nextExpiryAt) nextExpiryAt = meta.expiresAt;
    emitChange('add');
    return publicSecretMeta(meta);
  }

  function canRevealSecret(id, viewerDeviceId, now = Date.now()) {
    sweepExpired(now);
    const entry = secrets.get(id);
    return Boolean(entry && viewerDeviceId && entry.meta.target === viewerDeviceId && entry.meta.fromDeviceId !== viewerDeviceId);
  }

  function revealSecret(id, viewerDeviceId, now = Date.now()) {
    sweepExpired(now);
    const entry = secrets.get(id);
    if (!entry || !viewerDeviceId || entry.meta.target !== viewerDeviceId || entry.meta.fromDeviceId === viewerDeviceId) {
      return null;
    }
    return {
      id: entry.meta.id,
      text: entry.text,
      expiresAt: entry.meta.expiresAt,
    };
  }

  function ackSecret(id, viewerDeviceId, now = Date.now()) {
    sweepExpired(now);
    const entry = secrets.get(id);
    if (!entry || !viewerDeviceId || entry.meta.target !== viewerDeviceId || entry.meta.fromDeviceId === viewerDeviceId) {
      return false;
    }
    clearSecretEntry(id);
    emitChange('delete');
    return true;
  }

  function addText({ text, target = 'all', from = 'Web', fromDeviceId = null, secret = false, ttlMs = defaultTtlMs, now = Date.now() }) {
    if (secret) {
      return addSecret({ text, target, from, fromDeviceId, ttlMs: secretTtlMs, now });
    }
    sweepExpired(now);
    const value = String(text ?? '').trim();
    if (!value) throw Object.assign(new Error('Text cannot be empty.'), { status: 400 });
    const size = Buffer.byteLength(value, 'utf8');
    if (size > MAX_TEXT_BYTES) {
      throw Object.assign(new Error(`Text exceeds ${Math.round(MAX_TEXT_BYTES / 1024)} KB limit.`), { status: 413 });
    }
    if (totalStoredBytes() + size > maxTotalBytes) {
      throw Object.assign(new Error('Drop storage quota exceeded. Delete old items first.'), { status: 507 });
    }

    const kind = URL_RE.test(value) ? 'link' : 'text';
    const item = {
      id: makeId(),
      kind,
      target: normalizeTarget(target),
      from: normalizeFrom(from),
      ...(fromDeviceId ? { fromDeviceId: String(fromDeviceId) } : {}),
      createdAt: now,
      expiresAt: now + ttlMs,
      pinned: false,
      text: value,
      fileName: null,
      mimeType: 'text/plain; charset=utf-8',
      size,
    };
    items.unshift(item);
    if (item.expiresAt < nextExpiryAt) nextExpiryAt = item.expiresAt;
    saveIndex();
    emitChange('add');
    return item;
  }

  async function addFileStream(stream, { fileName, mimeType, target = 'all', from = 'Web', fromDeviceId = null, originalSize = null, ttlMs = defaultTtlMs, now = Date.now() }) {
    sweepExpired(now);
    const cleanName = sanitizeFileName(fileName);
    const mime = inferMimeType(cleanName, mimeType);
    const id = makeId();
    const finalPath = filePathFor(id);
    const availableQuota = maxTotalBytes - totalStoredBytes();
    const limit = Math.min(maxFileBytes, availableQuota);

    if (limit <= 0) {
      stream.resume();
      throw Object.assign(new Error('Drop storage quota exceeded. Delete old items first.'), { status: 507 });
    }

    const bytes = await saveUpload(stream, finalPath, { maxFileBytes, availableQuota });

    const kind = isInlineSafeImage(mime) ? 'image' : 'file';
    const item = {
      id,
      kind,
      target: normalizeTarget(target),
      from: normalizeFrom(from),
      ...(fromDeviceId ? { fromDeviceId: String(fromDeviceId) } : {}),
      createdAt: now,
      expiresAt: now + ttlMs,
      pinned: false,
      text: null,
      fileName: cleanName,
      mimeType: mime,
      size: bytes,
      ...(originalSize ? { originalSize } : {}),
    };
    items.unshift(item);
    if (item.expiresAt < nextExpiryAt) nextExpiryAt = item.expiresAt;
    saveIndex();
    emitChange('add');
    return item;
  }

  function extend(id, { hours = 24, pinned } = {}, now = Date.now()) {
    sweepExpired(now);
    if (secrets.has(id)) {
      throw Object.assign(new Error('Secrets cannot be pinned or extended.'), { status: 400 });
    }
    const item = items.find((it) => it.id === id);
    if (!item) return null;

    if (typeof pinned === 'boolean') {
      item.pinned = pinned;
      item.expiresAt = pinned ? null : now + defaultTtlMs;
    } else {
      const addHours = Number(hours);
      if (!Number.isFinite(addHours) || addHours < 1 || addHours > 168) {
        throw Object.assign(new Error('hours must be between 1 and 168.'), { status: 400 });
      }
      item.pinned = false;
      const base = typeof item.expiresAt === 'number' && item.expiresAt > now ? item.expiresAt : now;
      item.expiresAt = base + addHours * 60 * 60 * 1000;
    }

    recomputeNextExpiry();
    saveIndex();
    emitChange('update');
    return item;
  }

  function remove(id) {
    if (clearSecretEntry(id)) {
      emitChange('delete');
      return true;
    }
    const idx = items.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    const [gone] = items.splice(idx, 1);
    removeBlob(gone.id);
    recomputeNextExpiry();
    saveIndex();
    emitChange('delete');
    return true;
  }

  function clearAllSecretTimers() {
    for (const entry of secrets.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    secrets.clear();
    recomputeNextExpiry();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Initial cleanup of any orphaned .part files or expired blobs
  try {
    for (const f of fs.readdirSync(filesDir)) {
      if (f.endsWith('.part')) fs.unlinkSync(path.join(filesDir, f));
    }
  } catch {
    // ignore
  }
  try {
    for (const f of fs.readdirSync(thumbsDir)) {
      if (f.endsWith('.part')) fs.unlinkSync(path.join(thumbsDir, f));
    }
  } catch {
    // ignore
  }
  sweepExpired({ checkBlobs: true });

  return {
    get targets() {
      return getTargets();
    },
    getTargets,
    upsertDevice,
    removeDevice,
    list,
    get,
    filePathFor,
    thumbPathFor,
    thumbsDir,
    addText,
    addSecret,
    canRevealSecret,
    revealSecret,
    ackSecret,
    addFileStream,
    extend,
    remove,
    sweepExpired,
    subscribe,
    emitChange,
    clearAllSecretTimers,
  };
}
