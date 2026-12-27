import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 4;
const REFRESH_MS = 90 * 86_400_000;
const RETRY_MS = 86_400_000;
const PARALLEL = 4;
const MAX_MEM_ENTRIES = 200;

/* ---------- Fetching: public HTTPS sites only, never the home network or tailnet ---------- */
const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) blocked.addSubnet(ip, bits, 'ipv4');
export function isPublicAddress(address) {
  if (net.isIPv4(address)) return !blocked.check(address, 'ipv4');
  // 2000::/3 is all public IPv6; everything else is local, mapped or reserved.
  return net.isIPv6(address) && /^[23][0-9a-f]{3}:/i.test(address);
}

/** Checked at connect time, so a name can't point somewhere else after the check. */
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err);
    if (!found.length || !found.every((a) => isPublicAddress(a.address))) return callback(new Error('Not a public address.'));
    return options.all ? callback(null, found) : callback(null, found[0].address, found[0].family);
  });
}

function getOnce(url) {
  return new Promise((resolve, reject) => {
    if (url.protocol !== 'https:' || net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw new Error('Not a public site.');
    const req = https.get(url, {
      lookup: publicLookup,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html,image/*,*/*;q=0.8', 'Accept-Encoding': 'gzip' },
    }, (res) => {
      const chunks = [];
      let size = 0;
      const done = () => {
        let body = Buffer.concat(chunks);
        try {
          if (res.headers['content-encoding'] === 'gzip') {
            body = zlib.gunzipSync(body, { maxOutputLength: 8 * MAX_BYTES, finishFlush: zlib.constants.Z_SYNC_FLUSH });
          }
          resolve({ status: res.statusCode, location: res.headers.location, body, complete: size <= MAX_BYTES });
        } catch (err) {
          reject(err);
        }
      };
      res.on('data', (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        // The icon links are at the top of a page, so the start of a huge one is enough.
        if (size > MAX_BYTES) { done(); res.destroy(); }
      });
      res.on('end', done);
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

export async function publicGet(address) {
  let url = new URL(address);
  for (let i = 0; i <= MAX_REDIRECTS; i += 1) {
    const res = await getOnce(url);
    if (res.status < 300 || res.status >= 400 || !res.location) return { ...res, url: url.href };
    url = new URL(res.location, url);
  }
  throw new Error('Too many redirects.');
}

/* ---------- Finding the icon ---------- */
/** Goes by content, since sites often answer a missing icon with a web page. */
export function imageType(buf) {
  if (buf.length < 16) return null;
  if (buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (buf.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.readUInt32LE(0) === 0x00010000) return 'image/x-icon';
  if (/^\uFEFF?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(buf.toString('utf8', 0, 2048))) return 'image/svg+xml';
  return null;
}

/** Icon links in a page, best first: the home-screen icon, then vector, then the largest. */
export function iconLinks(page, base) {
  const found = [];
  for (const [tag] of page.matchAll(/<link\b[^>]*>/gi)) {
    const attr = (name) => {
      const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
      return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').replace(/&amp;/g, '&').trim();
    };
    const rel = attr('rel').toLowerCase().split(/\s+/);
    const isTouch = rel.some((r) => r.startsWith('apple-touch-icon'));
    if (!isTouch && !rel.includes('icon')) continue;
    try {
      const url = new URL(attr('href'), base);
      if (!attr('href') || url.protocol !== 'https:') continue;
      const size = Math.min(parseInt(attr('sizes'), 10) || 0, 512);
      const isSvg = url.pathname.endsWith('.svg') || attr('type') === 'image/svg+xml';
      found.push({ url: url.href, score: (isTouch ? 2000 : isSvg ? 1000 : 0) + size });
    } catch {
      // not a usable link
    }
  }
  return [...new Set(found.sort((a, b) => b.score - a.score).map((f) => f.url))];
}

/** The host itself, then its parents: console.example.com, example.com. */
function hostsFor(host) {
  const labels = host.split('.');
  return labels.slice(0, Math.max(1, labels.length - 1)).map((_, i) => labels.slice(i).join('.')).slice(0, 3);
}

export async function findLogo(host, get = publicGet) {
  for (const name of hostsFor(host)) {
    const root = `https://${name}/`;
    let links = [];
    try {
      const page = await get(root);
      links = iconLinks(page.body.toString('utf8'), page.url).slice(0, 3);
    } catch {
      // the usual paths below may still work
    }
    for (const url of new Set([...links, `${root}apple-touch-icon.png`, `${root}favicon.ico`])) {
      try {
        const res = await get(url);
        const type = res.status === 200 && res.complete ? imageType(res.body) : null;
        if (type) return { type, body: res.body };
      } catch {
        // try the next one
      }
    }
  }
  return null;
}

/* ---------- Store ---------- */
export function logoHost(account) {
  try {
    const { hostname } = new URL(account.url || account.billingUrl);
    return hostname.includes('.') && !net.isIP(hostname) ? hostname.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

/** Saved logos by site. Missing or old ones are fetched in the background. */
export function createLogoStore({ dataDir, find = findLogo }) {
  const dir = path.join(dataDir, 'logos');
  const indexPath = path.join(dir, 'index.json');
  const keyOf = (host) => crypto.createHash('sha256').update(host).digest('hex').slice(0, 16);
  let index = {}; // key -> { type: string | null, at }
  try {
    index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) || {};
  } catch {
    // only a cache, so start over
  }
  const queue = [];
  const pending = new Set();
  const memCache = new Map(); // key -> { type, body, etag, gzip, br }
  let running = 0;

  function putMem(key, type, body) {
    const etag = `W/"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
    const isSvg = type === 'image/svg+xml';
    let gzipCache;
    let brCache;
    const entry = {
      type,
      body,
      etag,
      get gzip() {
        if (!isSvg) return null;
        if (gzipCache === undefined) gzipCache = zlib.gzipSync(body, { level: 6 });
        return gzipCache;
      },
      get br() {
        if (!isSvg) return null;
        if (brCache === undefined) brCache = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
        return brCache;
      },
    };
    if (memCache.has(key)) memCache.delete(key);
    else if (memCache.size >= MAX_MEM_ENTRIES) {
      const oldest = memCache.keys().next().value;
      if (oldest !== undefined) memCache.delete(oldest);
    }
    memCache.set(key, entry);
    return entry;
  }

  function save(key, logo) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (logo) {
      fs.writeFileSync(path.join(dir, key), logo.body, { mode: 0o600 });
      putMem(key, logo.type, logo.body);
    }
    // A failed refresh keeps the logo we have.
    index[key] = { type: logo?.type ?? index[key]?.type ?? null, at: Date.now(), ok: Boolean(logo) };
    fs.writeFileSync(`${indexPath}.tmp`, JSON.stringify(index), { mode: 0o600 });
    fs.renameSync(`${indexPath}.tmp`, indexPath);
  }

  async function work() {
    running += 1;
    while (queue.length) {
      const host = queue.shift();
      const key = keyOf(host);
      try {
        save(key, await find(host));
      } catch (err) {
        index[key] = { ...index[key], type: index[key]?.type ?? null, at: Date.now(), ok: false };
        console.error(`[logos] Could not save a logo: ${err.message}`);
      }
      pending.delete(key);
    }
    running -= 1;
  }

  function readMeta(key) {
    const type = Object.hasOwn(index, key) ? index[key].type : null;
    if (!type) {
      memCache.delete(key);
      return null;
    }
    const cached = memCache.get(key);
    if (cached && cached.type === type) {
      memCache.delete(key);
      memCache.set(key, cached);
      return cached;
    }
    try {
      const body = fs.readFileSync(path.join(dir, key));
      return putMem(key, type, body);
    } catch {
      memCache.delete(key);
      delete index[key];
      return null;
    }
  }

  return {
    /** The logo's key once it's saved, else null. Queues a fetch when needed. */
    keyFor(account) {
      const host = logoHost(account);
      if (!host) return null;
      const key = keyOf(host);
      const entry = index[key];
      if (!pending.has(key) && (!entry || Date.now() - entry.at > (entry.ok ? REFRESH_MS : RETRY_MS))) {
        pending.add(key);
        queue.push(host);
        if (running < PARALLEL) void work();
      }
      return entry?.type ? key : null;
    },
    isLoading: () => pending.size > 0,
    readMeta,
    read(key) {
      const entry = readMeta(key);
      return entry ? { type: entry.type, body: entry.body } : null;
    },
  };
}
