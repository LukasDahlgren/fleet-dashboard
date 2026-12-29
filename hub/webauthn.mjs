import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isLoopbackIp } from './drop.mjs';

export const WEBAUTHN_CHALLENGE_TTL_MS = 60_000;
const MAX_PENDING_CHALLENGES = 200;
const MAX_CREDENTIALS_PER_DEVICE = 5;
const ALLOWED_ALGS = new Set([-7, -257]); // ES256, RS256
const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  if (typeof str !== 'string' || !str || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw Object.assign(new Error('Invalid base64url encoding.'), { status: 400 });
  }
  return Buffer.from(str, 'base64url');
}

export function isValidWebAuthnRpId(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!clean || clean === 'localhost' || clean.length > 253) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)) return false;
  if (clean.includes(':')) return false;
  return DNS_HOST_RE.test(clean);
}

/**
 * Resolves the expected HTTPS WebAuthn origin and RP ID from the request,
 * trusting X-Forwarded-Host / X-Forwarded-Proto ONLY when the socket peer is loopback
 * (i.e. tailscale serve reverse proxy). Returns null if the request is not on a
 * secure DNS hostname context.
 */
export function resolveWebAuthnOrigin(req) {
  const remoteAddr = req.socket?.remoteAddress || '';
  if (!isLoopbackIp(remoteAddr)) {
    return null;
  }
  const rawFwdHost = req.headers['x-forwarded-host'];
  if (typeof rawFwdHost !== 'string' || !rawFwdHost.trim()) {
    return null;
  }
  const fwdHost = rawFwdHost.split(',')[0].trim();
  if (!fwdHost || /[\s/@\\]/.test(fwdHost)) {
    return null;
  }
  const rawFwdProto = req.headers['x-forwarded-proto'];
  if (typeof rawFwdProto === 'string' && rawFwdProto.trim()) {
    const proto = rawFwdProto.split(',')[0].trim().toLowerCase();
    if (proto !== 'https') return null;
  }
  let parsed;
  try {
    parsed = new URL(`https://${fwdHost}`);
  } catch {
    return null;
  }
  const rpId = parsed.hostname.toLowerCase();
  if (!isValidWebAuthnRpId(rpId)) {
    return null;
  }
  const origin = parsed.origin.toLowerCase();
  const reqOrigin = req.headers.origin;
  if (reqOrigin && String(reqOrigin).toLowerCase() !== origin) {
    return null;
  }
  return { origin, rpId };
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

function parseClientData(clientDataB64) {
  const rawBuf = b64urlDecode(clientDataB64);
  if (rawBuf.length < 2 || rawBuf.length > 16_384) {
    throw Object.assign(new Error('Invalid clientDataJSON size.'), { status: 400 });
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Malformed clientDataJSON.'), { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object') {
    throw Object.assign(new Error('Malformed clientDataJSON.'), { status: 400 });
  }
  return { rawBuf, parsed };
}

function parseAuthenticatorData(authDataB64) {
  const buf = b64urlDecode(authDataB64);
  if (buf.length < 37 || buf.length > 16_384) {
    throw Object.assign(new Error('Invalid authenticatorData length.'), { status: 400 });
  }
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf.readUInt8(32);
  const signCount = buf.readUInt32BE(33);
  const up = Boolean(flags & 0x01);
  const uv = Boolean(flags & 0x04);
  const at = Boolean(flags & 0x40);
  let attestedCredentialId = null;
  if (at && buf.length >= 55) {
    const credIdLen = buf.readUInt16BE(53);
    if (credIdLen > 0 && 55 + credIdLen <= buf.length) {
      attestedCredentialId = b64urlEncode(buf.subarray(55, 55 + credIdLen));
    }
  }
  return { buf, rpIdHash, flags, up, uv, at, signCount, attestedCredentialId };
}

function validateSpkiKey(spkiB64, alg) {
  if (!ALLOWED_ALGS.has(alg)) {
    throw Object.assign(new Error('Unsupported WebAuthn algorithm. Use ES256 (-7) or RS256 (-257).'), { status: 400 });
  }
  const spkiBuf = b64urlDecode(spkiB64);
  if (spkiBuf.length < 32 || spkiBuf.length > 4096) {
    throw Object.assign(new Error('Invalid public key size.'), { status: 400 });
  }
  let keyObj;
  try {
    keyObj = crypto.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
  } catch {
    throw Object.assign(new Error('Invalid SPKI public key.'), { status: 400 });
  }
  if (alg === -7) {
    if (keyObj.asymmetricKeyType !== 'ec' || keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw Object.assign(new Error('ES256 credential must use a P-256 EC public key.'), { status: 400 });
    }
  } else if (alg === -257) {
    if (keyObj.asymmetricKeyType !== 'rsa' || (keyObj.asymmetricKeyDetails?.modulusLength || 0) < 2048) {
      throw Object.assign(new Error('RS256 credential must use an RSA key of at least 2048 bits.'), { status: 400 });
    }
  }
  return { spkiBuf, keyObj };
}

export function createWebAuthnStore({
  dataDir,
  challengeTtlMs = WEBAUTHN_CHALLENGE_TTL_MS,
  rpName = 'Fleet',
}) {
  const storePath = path.join(dataDir, 'webauthn.json');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let credentials = []; // { credentialId, deviceId, rpId, publicKeySpki, alg, signCount, createdAt }
  const challenges = new Map(); // challengeStr -> { challenge, deviceId, purpose, secretId, origin, rpId, expiresAt }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (Array.isArray(raw?.credentials)) {
        credentials = raw.credentials.filter(
          (c) => c
            && typeof c.credentialId === 'string'
            && typeof c.deviceId === 'string'
            && typeof c.rpId === 'string'
            && typeof c.publicKeySpki === 'string'
            && ALLOWED_ALGS.has(c.alg)
        );
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error('[webauthn] Could not read webauthn.json, starting clean:', err.message);
      }
    }
  }

  function save() {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify({ version: 1, credentials }, null, 2);
    fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, storePath);
    try {
      fs.chmodSync(storePath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
  }

  load();

  function pruneChallenges(now = Date.now()) {
    for (const [key, rec] of challenges.entries()) {
      if (rec.expiresAt <= now) challenges.delete(key);
    }
    if (challenges.size >= MAX_PENDING_CHALLENGES) {
      // Evict oldest entries first
      const overflow = challenges.size - MAX_PENDING_CHALLENGES + 1;
      let n = 0;
      for (const key of challenges.keys()) {
        challenges.delete(key);
        n += 1;
        if (n >= overflow) break;
      }
    }
  }

  function getCredentialsForDevice(deviceId, rpId = null) {
    if (!deviceId) return [];
    return credentials.filter((c) => c.deviceId === deviceId && (!rpId || c.rpId === rpId));
  }

  function isDeviceEnrolled(deviceId) {
    return Boolean(deviceId && credentials.some((c) => c.deviceId === deviceId));
  }

  function issueChallenge({ deviceId, purpose, secretId = null, origin, rpId, now = Date.now() }) {
    pruneChallenges(now);
    const challenge = b64urlEncode(crypto.randomBytes(32));
    challenges.set(challenge, {
      challenge,
      deviceId,
      purpose,
      secretId: secretId || null,
      origin,
      rpId,
      expiresAt: now + challengeTtlMs,
    });
    return challenge;
  }

  function consumeChallenge({ challenge, deviceId, purpose, secretId = null, origin, rpId, now = Date.now() }) {
    if (typeof challenge !== 'string' || !challenge) {
      throw Object.assign(new Error('Missing WebAuthn challenge.'), { status: 403 });
    }
    const rec = challenges.get(challenge);
    if (!rec) {
      throw Object.assign(new Error('Invalid or already-used WebAuthn challenge.'), { status: 403 });
    }
    if (rec.expiresAt <= now) {
      challenges.delete(challenge);
      throw Object.assign(new Error('WebAuthn challenge expired.'), { status: 403 });
    }
    if (rec.deviceId !== deviceId) {
      throw Object.assign(new Error('WebAuthn challenge does not match this device.'), { status: 403 });
    }
    if (rec.purpose !== purpose) {
      throw Object.assign(new Error('WebAuthn challenge purpose mismatch.'), { status: 403 });
    }
    if (purpose === 'reveal' && rec.secretId !== secretId) {
      throw Object.assign(new Error('WebAuthn challenge is not bound to this secret.'), { status: 403 });
    }
    if (purpose === 'unlock' && (!secretId || rec.secretId !== secretId)) {
      throw Object.assign(new Error('WebAuthn challenge is not bound to this machine.'), { status: 403 });
    }
    // Single-use: burn immediately once device/purpose/secret match.
    challenges.delete(challenge);
    if (rec.origin !== origin || rec.rpId !== rpId) {
      throw Object.assign(new Error('WebAuthn origin mismatch.'), { status: 403 });
    }
    return rec;
  }

  // Browsers bind credentials to the hostname, so renaming the Hub in Tailscale leaves them unusable.
  // hubRpId must come from Tailscale itself: the forwarded host alone can be spoofed by the client.
  function isStrandedByRename(deviceId, rpId, hubRpId) {
    return Boolean(rpId && rpId === hubRpId && isDeviceEnrolled(deviceId) && !getCredentialsForDevice(deviceId, rpId).length);
  }

  // Adding a second credential without proving the first would bypass it, unless a rename made the first unusable.
  function assertCanEnroll(deviceId, rpId, hubRpId) {
    if (isDeviceEnrolled(deviceId) && !isStrandedByRename(deviceId, rpId, hubRpId)) {
      throw Object.assign(new Error('Biometric unlock is already on for this device. Turn it off first.'), { status: 409 });
    }
  }

  function createRegistrationOptions({ deviceId, deviceName, origin, rpId, hubRpId = null, now = Date.now() }) {
    assertCanEnroll(deviceId, rpId, hubRpId);
    const challenge = issueChallenge({ deviceId, purpose: 'register', secretId: null, origin, rpId, now });
    const existing = getCredentialsForDevice(deviceId, rpId);
    return {
      challenge,
      rp: { name: rpName, id: rpId },
      user: {
        id: b64urlEncode(Buffer.from(deviceId, 'utf8')),
        name: deviceId,
        displayName: String(deviceName || deviceId),
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
      timeout: challengeTtlMs,
      attestation: 'none',
      excludeCredentials: existing.map((c) => ({ type: 'public-key', id: c.credentialId })),
    };
  }

  function verifyRegistration({ deviceId, origin, rpId, hubRpId = null, credential, now = Date.now() }) {
    assertCanEnroll(deviceId, rpId, hubRpId);
    if (!credential || typeof credential !== 'object') {
      throw Object.assign(new Error('Missing registration credential.'), { status: 400 });
    }
    const credentialId = String(credential.id || '').trim();
    const credIdBuf = b64urlDecode(credentialId);
    if (credIdBuf.length < 1 || credIdBuf.length > 1024) {
      throw Object.assign(new Error('Invalid credential ID length.'), { status: 400 });
    }
    const normalizedCredId = b64urlEncode(credIdBuf);

    const { parsed: clientData } = parseClientData(credential.clientDataJSON);
    if (clientData.type !== 'webauthn.create') {
      throw Object.assign(new Error('Invalid clientData type for registration.'), { status: 403 });
    }
    consumeChallenge({
      challenge: clientData.challenge,
      deviceId,
      purpose: 'register',
      secretId: null,
      origin,
      rpId,
      now,
    });
    if (String(clientData.origin || '').toLowerCase() !== origin) {
      throw Object.assign(new Error('WebAuthn origin mismatch.'), { status: 403 });
    }

    const authData = parseAuthenticatorData(credential.authenticatorData);
    const expectedRpIdHash = sha256(Buffer.from(rpId, 'utf8'));
    if (!crypto.timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
      throw Object.assign(new Error('WebAuthn rpIdHash mismatch.'), { status: 403 });
    }
    if (!authData.up || !authData.uv) {
      throw Object.assign(new Error('User presence and biometric verification are required.'), { status: 403 });
    }
    if (authData.attestedCredentialId && authData.attestedCredentialId !== normalizedCredId) {
      throw Object.assign(new Error('Credential ID does not match authenticatorData.'), { status: 403 });
    }

    const alg = Number(credential.publicKeyAlgorithm);
    const { spkiBuf } = validateSpkiKey(credential.publicKey, alg);

    // Reject duplicate credential IDs owned by another device
    if (credentials.some((c) => c.credentialId === normalizedCredId && c.deviceId !== deviceId)) {
      throw Object.assign(new Error('Credential is already registered to another device.'), { status: 409 });
    }

    // Anything left under another hostname was stranded by a rename; this credential replaces it.
    credentials = credentials.filter((c) => c.deviceId !== deviceId || c.rpId === rpId);
    const deviceCreds = credentials.filter((c) => c.deviceId === deviceId);
    if (deviceCreds.length >= MAX_CREDENTIALS_PER_DEVICE && !deviceCreds.some((c) => c.credentialId === normalizedCredId)) {
      throw Object.assign(new Error('Maximum number of credentials reached for this device.'), { status: 400 });
    }

    const record = {
      credentialId: normalizedCredId,
      deviceId,
      rpId,
      publicKeySpki: b64urlEncode(spkiBuf),
      alg,
      signCount: authData.signCount,
      createdAt: now,
    };
    const existingIdx = credentials.findIndex((c) => c.credentialId === normalizedCredId && c.deviceId === deviceId);
    if (existingIdx >= 0) credentials[existingIdx] = record;
    else credentials.push(record);

    save();
    return { credentialId: record.credentialId, rpId: record.rpId, alg: record.alg, createdAt: record.createdAt };
  }

  function createAssertionOptions({ deviceId, purpose, secretId = null, origin, rpId, now = Date.now() }) {
    const creds = getCredentialsForDevice(deviceId, rpId);
    if (!creds.length) {
      throw Object.assign(new Error('No WebAuthn credential enrolled for this device on this origin.'), { status: 400 });
    }
    const challenge = issueChallenge({ deviceId, purpose, secretId, origin, rpId, now });
    return {
      challenge,
      rpId,
      timeout: challengeTtlMs,
      userVerification: 'required',
      allowCredentials: creds.map((c) => ({ type: 'public-key', id: c.credentialId })),
    };
  }

  function verifyAssertion({ deviceId, purpose, secretId = null, origin, rpId, assertion, now = Date.now() }) {
    if (!assertion || typeof assertion !== 'object') {
      throw Object.assign(new Error('WebAuthn assertion is required.'), { status: 403, code: 'WEBAUTHN_REQUIRED' });
    }
    const credentialId = String(assertion.id || '').trim();
    const { rawBuf: clientDataBuf, parsed: clientData } = parseClientData(assertion.clientDataJSON);
    if (clientData.type !== 'webauthn.get') {
      throw Object.assign(new Error('Invalid clientData type for assertion.'), { status: 403 });
    }
    consumeChallenge({
      challenge: clientData.challenge,
      deviceId,
      purpose,
      secretId,
      origin,
      rpId,
      now,
    });
    if (String(clientData.origin || '').toLowerCase() !== origin) {
      throw Object.assign(new Error('WebAuthn origin mismatch.'), { status: 403 });
    }

    const cred = credentials.find((c) => c.credentialId === credentialId && c.deviceId === deviceId);
    if (!cred) {
      throw Object.assign(new Error('Credential does not belong to this device.'), { status: 403 });
    }
    if (cred.rpId !== rpId) {
      throw Object.assign(new Error('Credential RP ID mismatch.'), { status: 403 });
    }

    const authData = parseAuthenticatorData(assertion.authenticatorData);
    const expectedRpIdHash = sha256(Buffer.from(rpId, 'utf8'));
    if (!crypto.timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
      throw Object.assign(new Error('WebAuthn rpIdHash mismatch.'), { status: 403 });
    }
    if (!authData.up || !authData.uv) {
      throw Object.assign(new Error('User presence and biometric verification are required.'), { status: 403 });
    }
    if ((authData.signCount > 0 || cred.signCount > 0) && authData.signCount <= cred.signCount) {
      throw Object.assign(new Error('WebAuthn signature counter did not advance.'), { status: 403 });
    }

    const sigBuf = b64urlDecode(assertion.signature);
    const clientDataHash = sha256(clientDataBuf);
    const signedData = Buffer.concat([authData.buf, clientDataHash]);
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(cred.publicKeySpki, 'base64url'),
      format: 'der',
      type: 'spki',
    });

    let verified = false;
    if (cred.alg === -7) {
      verified = crypto.verify('sha256', signedData, publicKey, sigBuf);
    } else if (cred.alg === -257) {
      verified = crypto.verify(
        'sha256',
        signedData,
        { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        sigBuf
      );
    }
    if (!verified) {
      throw Object.assign(new Error('Invalid WebAuthn signature.'), { status: 403 });
    }

    if (authData.signCount > cred.signCount) {
      cred.signCount = authData.signCount;
      save();
    }
    return { credentialId: cred.credentialId, deviceId: cred.deviceId };
  }

  function removeDeviceCredentials(deviceId) {
    const before = credentials.length;
    credentials = credentials.filter((c) => c.deviceId !== deviceId);
    for (const [key, rec] of challenges.entries()) {
      if (rec.deviceId === deviceId) challenges.delete(key);
    }
    if (credentials.length !== before) {
      save();
      return true;
    }
    return false;
  }

  return {
    storePath,
    isDeviceEnrolled,
    isStrandedByRename,
    getCredentialsForDevice,
    createRegistrationOptions,
    verifyRegistration,
    createAssertionOptions,
    verifyAssertion,
    removeDeviceCredentials,
  };
}
