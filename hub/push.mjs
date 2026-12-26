import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_VAPID_SUBJECT = 'mailto:fleet@home-fleet.app';
const VAPID_TTL_SEC = 12 * 60 * 60;
const PUSH_TTL_SEC = 24 * 60 * 60;
const RECORD_SIZE = 4096;

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

function isBlockedPushHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true;
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function validatePushSubscription(raw, { allowInsecureLocalEndpoints = false } = {}) {
  if (!raw || typeof raw !== 'object') {
    throw Object.assign(new Error('Invalid push subscription.'), { status: 400 });
  }
  const endpointStr = String(raw.endpoint || '').trim();
  if (!endpointStr || endpointStr.length > 2048) {
    throw Object.assign(new Error('Invalid push endpoint.'), { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(endpointStr);
  } catch {
    throw Object.assign(new Error('Invalid push endpoint URL.'), { status: 400 });
  }
  const isLoopbackHttp = allowInsecureLocalEndpoints
    && parsed.protocol === 'http:'
    && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1');
  if (!isLoopbackHttp) {
    if (parsed.protocol !== 'https:') {
      throw Object.assign(new Error('Push endpoint must use HTTPS.'), { status: 400 });
    }
    if (!allowInsecureLocalEndpoints && isBlockedPushHost(parsed.hostname)) {
      throw Object.assign(new Error('Push endpoint host is not allowed.'), { status: 400 });
    }
  }

  const p256dh = String(raw.keys?.p256dh || '').trim();
  const auth = String(raw.keys?.auth || '').trim();
  const pubBuf = b64urlDecode(p256dh);
  const authBuf = b64urlDecode(auth);
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    throw Object.assign(new Error('Invalid push p256dh key.'), { status: 400 });
  }
  if (authBuf.length !== 16) {
    throw Object.assign(new Error('Invalid push auth secret.'), { status: 400 });
  }

  return {
    endpoint: parsed.href,
    keys: {
      p256dh: b64urlEncode(pubBuf),
      auth: b64urlEncode(authBuf),
    },
  };
}

export function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pubRaw = Buffer.concat([
    Buffer.from([0x04]),
    b64urlDecode(jwk.x),
    b64urlDecode(jwk.y),
  ]);
  return {
    publicKey: b64urlEncode(pubRaw),
    privateJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
    publicKeyObject: publicKey,
    privateKeyObject: privateKey,
  };
}

function hydrateVapidKeys(stored) {
  if (!stored?.privateJwk?.d || !stored?.privateJwk?.x || !stored?.privateJwk?.y) {
    return null;
  }
  try {
    const privateJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: stored.privateJwk.x,
      y: stored.privateJwk.y,
      d: stored.privateJwk.d,
    };
    const privateKeyObject = crypto.createPrivateKey({ key: privateJwk, format: 'jwk' });
    const publicKeyObject = crypto.createPublicKey(privateKeyObject);
    const pubRaw = Buffer.concat([
      Buffer.from([0x04]),
      b64urlDecode(privateJwk.x),
      b64urlDecode(privateJwk.y),
    ]);
    return {
      publicKey: b64urlEncode(pubRaw),
      privateJwk,
      publicKeyObject,
      privateKeyObject,
    };
  } catch {
    return null;
  }
}

export function createVapidAuthHeader({
  endpoint,
  subject = DEFAULT_VAPID_SUBJECT,
  vapidKeys,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const audience = new URL(endpoint).origin;
  const header = b64urlEncode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64urlEncode(JSON.stringify({
    aud: audience,
    exp: nowSec + VAPID_TTL_SEC,
    sub: subject,
  }));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: vapidKeys.privateKeyObject,
    dsaEncoding: 'ieee-p1363',
  });
  const token = `${signingInput}.${b64urlEncode(sig)}`;
  return `vapid t=${token}, k=${vapidKeys.publicKey}`;
}

/**
 * Encrypts a Web Push payload according to RFC 8291 (aes128gcm) / RFC 8188.
 * Optional `salt` and `asPrivateKey` parameters allow deterministic testing against RFC test vectors.
 */
export function encryptWebPushPayload(plaintext, { p256dh, auth }, { salt, asPrivateKey } = {}) {
  const payloadBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const uaPublic = Buffer.isBuffer(p256dh) ? p256dh : b64urlDecode(p256dh);
  const authSecret = Buffer.isBuffer(auth) ? auth : b64urlDecode(auth);

  const asEcdh = crypto.createECDH('prime256v1');
  if (asPrivateKey) {
    asEcdh.setPrivateKey(Buffer.isBuffer(asPrivateKey) ? asPrivateKey : b64urlDecode(asPrivateKey));
  } else {
    asEcdh.generateKeys();
  }
  const asPublic = asEcdh.getPublicKey();
  const ecdhSecret = asEcdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'ascii'),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

  const recordSalt = salt
    ? (Buffer.isBuffer(salt) ? salt : b64urlDecode(salt))
    : crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, recordSalt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, recordSalt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  // Final record delimiter byte (0x02) with zero padding.
  const padded = Buffer.concat([payloadBuf, Buffer.from([0x02])]);
  const recordSize = Math.max(RECORD_SIZE, padded.length + 17);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  recordSalt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted]);
}

function dropKindBody(kind) {
  switch (kind) {
    case 'image': return 'New image';
    case 'file': return 'New file';
    case 'link': return 'New link';
    case 'text': return 'New text';
    case 'secret': return 'New secret';
    default: return 'New item';
  }
}

export function buildDropPushPayload(item, { badge } = {}) {
  const from = item.from || 'Fleet';
  const title = `Drop from ${from}`;
  const body = dropKindBody(item.kind);
  const payload = {
    title,
    body,
    url: '/#/drop',
    itemId: item.id,
    kind: item.kind,
    from,
    target: item.target,
  };
  if (typeof badge === 'number' && Number.isFinite(badge) && badge >= 0) {
    payload.badge = badge;
  }
  return payload;
}

export function createPushStore({
  dataDir,
  subject = DEFAULT_VAPID_SUBJECT,
  fetchImpl = globalThis.fetch,
  allowInsecureLocalEndpoints = false,
  timeoutMs = 10_000,
}) {
  const storePath = path.join(dataDir, 'push.json');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let vapidKeys = null;
  let subscriptions = []; // { deviceId, endpoint, keys: { p256dh, auth }, createdAt, updatedAt }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      vapidKeys = hydrateVapidKeys(raw?.vapid);
      if (Array.isArray(raw?.subscriptions)) {
        subscriptions = raw.subscriptions.filter(
          (s) => s && typeof s.deviceId === 'string' && typeof s.endpoint === 'string' && s.keys?.p256dh && s.keys?.auth
        );
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error('[push] Could not read push.json, starting fresh:', err.message);
      }
    }
    if (!vapidKeys) {
      vapidKeys = generateVapidKeys();
      save();
    }
  }

  function save() {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify({
      version: 1,
      vapid: {
        publicKey: vapidKeys.publicKey,
        privateJwk: vapidKeys.privateJwk,
      },
      subscriptions,
    }, null, 2);
    fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, storePath);
    try {
      fs.chmodSync(storePath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
  }

  load();

  function getPublicKey() {
    return vapidKeys.publicKey;
  }

  function listSubscriptions(deviceId = null) {
    const filtered = deviceId ? subscriptions.filter((s) => s.deviceId === deviceId) : subscriptions;
    return filtered.map((s) => ({
      deviceId: s.deviceId,
      endpoint: s.endpoint,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }

  function subscribe(deviceId, rawSub) {
    if (!deviceId) throw Object.assign(new Error('Device not authorized.'), { status: 403 });
    const clean = validatePushSubscription(rawSub, { allowInsecureLocalEndpoints });
    const now = Date.now();
    const idx = subscriptions.findIndex((s) => s.endpoint === clean.endpoint);
    if (idx >= 0) {
      subscriptions[idx] = {
        ...subscriptions[idx],
        deviceId,
        keys: clean.keys,
        updatedAt: now,
      };
    } else {
      subscriptions.push({
        deviceId,
        endpoint: clean.endpoint,
        keys: clean.keys,
        createdAt: now,
        updatedAt: now,
      });
    }
    save();
    return listSubscriptions(deviceId).length;
  }

  function unsubscribe(deviceId, endpoint) {
    if (!deviceId) throw Object.assign(new Error('Device not authorized.'), { status: 403 });
    const target = String(endpoint || '').trim();
    const before = subscriptions.length;
    subscriptions = subscriptions.filter((s) => {
      if (s.deviceId !== deviceId) return true;
      if (!target) return false;
      return s.endpoint !== target;
    });
    if (subscriptions.length !== before) save();
    return listSubscriptions(deviceId).length;
  }

  function removeByEndpoint(endpoint) {
    const before = subscriptions.length;
    subscriptions = subscriptions.filter((s) => s.endpoint !== endpoint);
    if (subscriptions.length !== before) save();
  }

  async function sendToSubscription(sub, payloadObj) {
    const body = encryptWebPushPayload(JSON.stringify(payloadObj), sub.keys);
    const authorization = createVapidAuthHeader({
      endpoint: sub.endpoint,
      subject,
      vapidKeys,
    });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: authorization,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(body.length),
          TTL: String(PUSH_TTL_SEC),
          Urgency: 'high',
        },
        body,
        signal: ctrl.signal,
      });
      if (res.status === 404 || res.status === 410) {
        removeByEndpoint(sub.endpoint);
        return { ok: false, status: res.status, removed: true };
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        return { ok: false, status: res.status, removed: false, detail: detail.slice(0, 200) };
      }
      return { ok: true, status: res.status, removed: false };
    } catch (err) {
      return { ok: false, status: 0, error: String(err?.message || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  function matchingSubscriptionsForDrop(item) {
    const fromId = item.fromDeviceId || null;
    if (item.target === 'all') {
      return subscriptions.filter((s) => !fromId || s.deviceId !== fromId);
    }
    return subscriptions.filter((s) => s.deviceId === item.target && (!fromId || s.deviceId !== fromId));
  }

  async function notifyDropItem(item, { getBadgeCount, message } = {}) {
    const targets = matchingSubscriptionsForDrop(item);
    if (!targets.length) return { sent: 0, attempted: 0 };

    const badgeCache = new Map();
    const results = await Promise.all(targets.map(async (sub) => {
      let badge;
      if (typeof getBadgeCount === 'function') {
        if (!badgeCache.has(sub.deviceId)) {
          try {
            badgeCache.set(sub.deviceId, getBadgeCount(sub.deviceId));
          } catch {
            badgeCache.set(sub.deviceId, undefined);
          }
        }
        badge = badgeCache.get(sub.deviceId);
      }
      const payload = { ...buildDropPushPayload(item, { badge }), ...message };
      const res = await sendToSubscription(sub, payload);
      if (!res.ok && !res.removed) {
        console.error(`[push] Delivery failed for ${sub.deviceId} (${res.status || res.error})${res.detail ? `: ${res.detail}` : ''}`);
      }
      return res;
    }));
    return {
      attempted: targets.length,
      sent: results.filter((r) => r.ok).length,
      removed: results.filter((r) => r.removed).length,
    };
  }

  /** Sends the same message to every subscribed device. */
  async function notifyAll({ title, body, url = '/#/', tag }) {
    const targets = [...subscriptions];
    const results = await Promise.all(targets.map((sub) => sendToSubscription(sub, { title, body, url, itemId: tag })));
    const failed = results.filter((r) => !r.ok && !r.removed);
    if (failed.length) console.error(`[push] ${failed.length} of ${targets.length} deliveries failed (${failed[0].status || failed[0].error})`);
    return { attempted: targets.length, sent: results.filter((r) => r.ok).length };
  }

  async function sendTest(deviceId, endpoint = null) {
    const targets = subscriptions.filter((s) => s.deviceId === deviceId && (!endpoint || s.endpoint === endpoint));
    if (!targets.length) {
      return { attempted: 0, sent: 0, removed: 0 };
    }
    const payload = {
      title: 'Fleet',
      body: 'Drop notifications are on for this device.',
      url: '/#/drop',
      itemId: `test_${Date.now()}`,
      kind: 'text',
      from: 'Fleet',
      target: deviceId,
    };
    const results = await Promise.all(targets.map(async (sub) => {
      const res = await sendToSubscription(sub, payload);
      if (!res.ok && !res.removed) {
        console.error(`[push] Test delivery failed for ${sub.deviceId} (${res.status || res.error})${res.detail ? `: ${res.detail}` : ''}`);
      }
      return res;
    }));
    return {
      attempted: targets.length,
      sent: results.filter((r) => r.ok).length,
      removed: results.filter((r) => r.removed).length,
    };
  }

  return {
    getPublicKey,
    listSubscriptions,
    subscribe,
    unsubscribe,
    notifyDropItem,
    notifyAll,
    sendTest,
  };
}
