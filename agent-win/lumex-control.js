'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

/** Written by the running Lumex, only for this Windows user: { port, key, pid }. The key is new at every start. */
const CONTROL_FILE = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'lumex', 'local-control.json');
const MAX_REPLY_BYTES = 1024 * 1024;
const READ_TIMEOUT_MS = 2000;
// Changing who can connect also moves the web address, which can take a while.
const ACT_TIMEOUT_MS = 60_000;

const PROBLEMS = {
  closed: 'Lumex is closed on this PC. Start it first.',
  // Lumex writes the file near the end of its start, so the two look the same from here.
  outdated: "Lumex is open but can't be controlled from Fleet. If it didn't just start, it needs an update.",
  silent: "Lumex is open but isn't answering.",
};
const problem = (reason) => ({ ok: false, reason, error: PROBLEMS[reason] });

function readControlFile(file) {
  try {
    const { port, key, pid } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof key !== 'string' || !/^[\w-]{20,200}$/.test(key)) return null;
    // Left behind by a Lumex that crashed: another program may have the port by now, and must not get the key.
    process.kill(pid, 0);
    return { port, key };
  } catch {
    return null;
  }
}

/** Resolves to { status, data }, or null when nothing useful answered. */
function ask({ port, key }, method, route, body, timeoutMs) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, method, path: route, agent: false,
      headers: { 'x-lumex-control-key': key, ...(payload && { 'Content-Type': 'application/json', 'Content-Length': payload.length }) },
    }, (res) => {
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
    req.end(payload || undefined);
  });
}

/**
 * Talks to the running Lumex. Lumex decides what may be asked and checks every action itself, so this only
 * carries them. `isRunning` tells a closed Lumex from one that is too old for this.
 */
function createLumexControl({ isRunning, file = CONTROL_FILE, readTimeoutMs = READ_TIMEOUT_MS, actTimeoutMs = ACT_TIMEOUT_MS }) {
  /** What Lumex shares now, or null. Cheap enough for every status check. */
  async function sharing() {
    const control = readControlFile(file);
    const reply = control && await ask(control, 'GET', '/sharing', undefined, readTimeoutMs);
    return reply?.status === 200 && reply.data?.switches ? reply.data : null;
  }

  async function why() {
    if (!(await isRunning())) return problem('closed');
    return problem(readControlFile(file) ? 'silent' : 'outdated');
  }

  /** { ok: true, state } or { ok: false, reason, error } */
  async function read() {
    const state = await sharing();
    return state ? { ok: true, state } : why();
  }

  /** { ok, message?, state? }, as Lumex answered, or { ok: false, reason, error }. */
  async function act(action) {
    const control = readControlFile(file);
    if (!control) return why();
    const reply = await ask(control, 'POST', '/action', action, actTimeoutMs);
    if (!reply || typeof reply.data?.ok !== 'boolean') return why();
    const { ok, message, state } = reply.data;
    return ok ? { ok, message, state } : { ok, error: message || 'Lumex could not do that.', state };
  }

  return { sharing, read, act };
}

/** The little that goes into the agent's status. The pairing code and titles stay out of it. */
function summarize(state) {
  if (!state) return null;
  const streams = Array.isArray(state.streams) ? state.streams : [];
  return {
    // A paused movie doesn't count: a tab left open would otherwise keep the PC on for good.
    playing: streams.filter((s) => s?.status !== 'Paused').length,
    tvOn: state.switches.tv?.on === true,
    dlnaOn: state.switches.dlna?.on === true,
  };
}

module.exports = { createLumexControl, summarize };
