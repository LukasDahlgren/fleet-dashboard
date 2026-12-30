'use strict';

const http = require('node:http');

/** media-ai in WSL (services/media-ai in the root repo), which Windows reaches on localhost. Asking never starts WSL or loads a model. */
const BASE_URL = 'http://127.0.0.1:8788';
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_APPS = 12;

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '') || null;

function use(raw) {
  const app = text(raw?.app, 32);
  return app && { app, task: text(raw.task, 60) };
}

/** What Fleet shows of the health check, or null when it isn't from media-ai. */
function summarize(health) {
  const llm = health?.llm;
  if (health?.ok !== true || typeof llm?.ready !== 'boolean') return null;
  return {
    model: text(llm.model, 60),
    ready: llm.ready,
    loaded: llm.loaded === true,
    unloadsInSec: Number.isFinite(llm.unloadsInSec) ? llm.unloadsInSec : null,
    working: use(llm.working),
    // Null when media-ai is too old to say.
    usedBy: Array.isArray(llm.usedBy)
      ? llm.usedBy.map((raw) => ({ ...use(raw), at: text(raw?.at, 40) })).filter((u) => u.app && !Number.isNaN(Date.parse(u.at))).slice(0, MAX_APPS)
      : null,
    whisperLoaded: health.whisper?.loaded === true,
  };
}

/** Resolves to { status, data }, or null when nothing useful answered. */
function ask(method, url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request(url, { method, agent: false, headers: { 'X-Client-Name': 'Fleet' } }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_REPLY_BYTES) req.destroy();
        else chunks.push(chunk);
      });
      res.on('error', () => resolve(null));
      res.on('close', () => resolve(null)); // after 'end' this changes nothing
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          resolve(null);
        }
      });
    });
    const timer = setTimeout(() => req.destroy(), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', () => resolve(null));
    req.end();
  });
}

/** Resolves to the summary, or null when media-ai doesn't answer. */
async function readLocalAi({ base = BASE_URL, timeoutMs = 1500 } = {}) {
  const reply = await ask('GET', `${base}/health`, timeoutMs);
  return reply?.status === 200 ? summarize(reply.data) : null;
}

/** Frees the GPU memory now: { ok: true, unloaded: [names] } or { ok: false, error }. media-ai refuses while a model is working. */
async function unloadLocalAi({ base = BASE_URL, timeoutMs = 20_000 } = {}) {
  const reply = await ask('POST', `${base}/unload`, timeoutMs);
  if (reply?.status === 200 && Array.isArray(reply.data?.unloaded)) {
    return { ok: true, unloaded: reply.data.unloaded.map((name) => text(name, 60)).filter(Boolean).slice(0, 5) };
  }
  if (reply?.status === 409) return { ok: false, error: 'Local AI is working right now. Try again in a moment.' };
  if (reply?.status === 404) return { ok: false, error: 'Restart media-ai in WSL to use this.' };
  return { ok: false, error: reply ? 'Local AI could not unload the model.' : 'Local AI didn\'t answer.' };
}

module.exports = { readLocalAi, unloadLocalAi, summarize };
