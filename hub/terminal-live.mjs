// The terminal inside Fleet: shows the "fleet" Rex session and types into it.
//
// Whoever gets past refusal() can run any command on the machine, so it is off unless config.json has a
// `terminal` block, and then only for this Mac and the Tailscale addresses listed there.
import net from 'node:net';
import os from 'node:os';
import { isLoopbackIp, normalizeForwardedIp, normalizeIp } from './drop.mjs';

const MAX_LINES = 1200;   // read again from further down once more than this has piled up
const KEEP_LINES = 600;   // scrollback shown above the live screen, roughly
const MAX_READ_BYTES = 900_000;
const MAX_TEXT = 100_000;
const MAX_PARTS = 200;
const MAX_UNSENT_BYTES = 4 * 1024 * 1024;
const SIZE_MAX_AGE_MS = 2000;
const KEY_RE = /^(?:(?:ctrl|alt|shift)\+){0,3}(?:[a-z]|enter|tab|escape|backspace|delete|up|down|left|right|home|end|page_up|page_down|space)$/;

export const BOLD = 1, DIM = 2, ITALIC = 4, UNDERLINE = 8, INVERSE = 16, STRIKE = 32, HIDDEN = 64, CURSOR = 128;

/* ---------- Who may use it ---------- */

/** The `terminal` block, checked. Null when it isn't set up. Throws when it is wrong. */
export function terminalAccess(block) {
  if (block === undefined || block === null || block === false) return null;
  const devices = block.devices ?? [];
  if (!Array.isArray(devices) || !devices.every((ip) => typeof ip === 'string' && net.isIP(ip))) {
    throw new Error('terminal.devices must list the Tailscale addresses that may use the terminal.');
  }
  return { devices: devices.map(normalizeIp) };
}

const OWN_ADDR_TTL_MS = 30_000;
let ownAddrCache = { at: 0, addrs: [] };
function ownAddresses() {
  const now = Date.now();
  if (ownAddrCache.at > 0 && now - ownAddrCache.at < OWN_ADDR_TTL_MS) return ownAddrCache.addrs;
  const addrs = Object.values(os.networkInterfaces()).flat().map((i) => normalizeIp(i.address));
  ownAddrCache = { at: now, addrs };
  return addrs;
}

/** Why a request is refused, or null. `hosts` are the names this Hub is opened by, which stops DNS rebinding. */
export function terminalRefusal(req, access, { hosts = [], own } = {}) {
  if (!access) return 'The terminal is turned off.';
  const h = req.headers;
  if (h['tailscale-funnel-request'] !== undefined) return 'Not open to the internet.';
  let host;
  try { host = new URL(`http://${h.host}`).hostname.replace(/^\[|\]$/g, ''); } catch { return 'Wrong address.'; }
  const ownList = own ?? ownAddresses();
  if (host !== 'localhost' && !ownList.includes(host) && !hosts.includes(host)) return 'Wrong address.';
  if (h['sec-fetch-site'] !== undefined && !['same-origin', 'none'].includes(h['sec-fetch-site'])) return 'Cross-site request.';
  // Only a proxy on this Mac, Tailscale Serve, is believed about who is asking.
  const direct = normalizeIp(req.socket?.remoteAddress);
  const ip = isLoopbackIp(direct) && h['x-forwarded-for'] !== undefined ? normalizeForwardedIp(h['x-forwarded-for']) : direct;
  return ip && (ownList.includes(ip) || access.devices.includes(ip)) ? null : 'This device may not use the terminal.';
}

/* ---------- What it shows ---------- */

const ZERO_WIDTH_RE = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const SCREEN_TOKEN_RE = /\x1b\[([0-?]*)[ -/]*([@-~])|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|(\n)|([^\x00-\x1f\x7f\x1b]+)|[\s\S]/g;
const sgrHex = (rgb) => `#${rgb.map((v) => Math.min(255, Number(v) || 0).toString(16).padStart(2, '0')).join('')}`;

const isWide = (c) => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
  || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0x1f300 && c <= 0x1faff);
const cellWidth = (char) => ZERO_WIDTH_RE.test(char) ? 0 : isWide(char.codePointAt(0)) ? 2 : 1;

function applySgr(style, params) {
  const codes = (params || '0').split(';');
  const color = (i) => {
    const sub = codes[i].split(':');
    if (sub.length > 1) { // 38:5:n, 38:2:r:g:b or 38:2::r:g:b
      return [sub[1] === '5' ? Number(sub[2]) : sgrHex(sub.slice(-3)), i];
    }
    return codes[i + 1] === '5' ? [Number(codes[i + 2]), i + 2] : [sgrHex(codes.slice(i + 2, i + 5)), i + 4];
  };
  for (let i = 0; i < codes.length; i += 1) {
    const [code, sub] = codes[i].split(':');
    const n = Number(code || 0);
    if (n === 0) Object.assign(style, { fg: null, bg: null, flags: 0 });
    else if (n === 1) style.flags |= BOLD;
    else if (n === 2) style.flags |= DIM;
    else if (n === 3) style.flags |= ITALIC;
    else if (n === 4) style.flags = sub === '0' ? style.flags & ~UNDERLINE : style.flags | UNDERLINE;
    else if (n === 7) style.flags |= INVERSE;
    else if (n === 8) style.flags |= HIDDEN;
    else if (n === 9) style.flags |= STRIKE;
    else if (n === 22) style.flags &= ~(BOLD | DIM);
    else if (n === 23) style.flags &= ~ITALIC;
    else if (n === 24) style.flags &= ~UNDERLINE;
    else if (n === 27) style.flags &= ~INVERSE;
    else if (n === 28) style.flags &= ~HIDDEN;
    else if (n === 29) style.flags &= ~STRIKE;
    else if (n >= 30 && n <= 37) style.fg = n - 30;
    else if (n >= 40 && n <= 47) style.bg = n - 40;
    else if (n >= 90 && n <= 97) style.fg = n - 82;
    else if (n >= 100 && n <= 107) style.bg = n - 92;
    else if (n === 39) style.fg = null;
    else if (n === 49) style.bg = null;
    else if (n === 38) [style.fg, i] = color(i);
    else if (n === 48) [style.bg, i] = color(i);
    else if (n === 58) [, i] = color(i);
  }
}

/** Splits a run list at the cursor's column and marks that cell. */
function withCursor(runs, column) {
  const out = [];
  let at = 0;
  let done = false;
  for (const [text, fg, bg, flags] of runs) {
    if (done) { out.push([text, fg, bg, flags]); continue; }
    const chars = [...text];
    let i = 0;
    for (; i < chars.length && at + cellWidth(chars[i]) <= column; i += 1) at += cellWidth(chars[i]);
    if (i === chars.length) { out.push([text, fg, bg, flags]); continue; }
    if (i > 0) out.push([chars.slice(0, i).join(''), fg, bg, flags]);
    out.push([chars[i], fg, bg, flags | CURSOR]);
    if (i + 1 < chars.length) out.push([chars.slice(i + 1).join(''), fg, bg, flags]);
    done = true;
  }
  if (!done) {
    if (column > at) out.push([' '.repeat(column - at), null, null, 0]);
    out.push([' ', null, null, CURSOR]);
  }
  return out;
}

/**
 * Rex's `vt` output as one list of [text, fg, bg, flags] per line. Colors are a palette number, `#rrggbb` or null.
 * Only colors, styles and the cursor are understood; every other escape sequence is dropped.
 */
export function parseScreen(content, rows) {
  const lines = [[]];
  const style = { fg: null, bg: null, flags: 0 };
  let cursor = null;
  let cursorShown = true;
  for (const [, params, final, newline, text] of content.matchAll(SCREEN_TOKEN_RE)) {
    if (text !== undefined) {
      const line = lines[lines.length - 1];
      const last = line[line.length - 1];
      if (last && last[1] === style.fg && last[2] === style.bg && last[3] === style.flags) last[0] += text;
      else line.push([text, style.fg, style.bg, style.flags]);
    } else if (newline) lines.push([]);
    else if (final === 'm') applySgr(style, params);
    else if (final === 'H') {
      const [row, column] = params.split(';');
      cursor = { row: Number(row || 1) - 1, column: Number(column || 1) - 1 };
    } else if (params === '?25' && (final === 'l' || final === 'h')) cursorShown = final === 'h';
  }
  const at = cursor && lines.length - rows + cursor.row;
  if (cursorShown && lines[at]) lines[at] = withCursor(lines[at], cursor.column);
  // Rows nothing has been written to yet.
  let end = lines.length;
  while (end > 1 && end - 1 > (at ?? -1) && !lines[end - 1].some(([text, , bg]) => text.trim() || bg !== null)) end -= 1;
  return lines.slice(0, end);
}

/** What to do to `prev` to get `next`: drop lines from the top, keep some, then add the rest. */
export function screenDelta(prev, next, moved = 0) {
  const drop = Math.min(Math.max(0, moved), prev.length);
  let keep = 0;
  while (keep < next.length && drop + keep < prev.length && prev[drop + keep] === next[keep]) keep += 1;
  return { drop, keep, lines: next.slice(keep) };
}

/* ---------- What it accepts ---------- */

/** Checks what a client typed. Each part is exactly one of text, paste or key. */
export function checkInput(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_PARTS) throw new Error('Nothing to type.');
  let size = 0;
  return parts.map((part) => {
    const names = Object.keys(part || {});
    const [name] = names;
    const value = part?.[name];
    if (names.length !== 1 || typeof value !== 'string' || !value) throw new Error('Unknown input.');
    if (name === 'key') {
      if (!KEY_RE.test(value)) throw new Error('Unknown key.');
      return { key: value };
    }
    size += value.length;
    if (size > MAX_TEXT) throw new Error('Too much text at once.');
    if (name === 'paste') return { paste: value };
    if (name === 'text' && !/[\x00-\x1f\x7f]/.test(value)) return { text: value };
    throw new Error('Unknown input.');
  });
}

export function checkSize(size) {
  const { columns, rows } = size || {};
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 20 || columns > 500 || rows < 5 || rows > 200) {
    throw new Error('Unknown terminal size.');
  }
  return { columns, rows };
}

export function exceedsMaxLines(content, maxLines = MAX_LINES) {
  let count = 0;
  let idx = -1;
  while ((idx = content.indexOf('\n', idx + 1)) !== -1) {
    count += 1;
    if (count >= maxLines) return true;
  }
  return false;
}

/* ---------- The live screen ---------- */

/**
 * `call(machine, sessionId, method, args)` runs a Rex block method, `find(machine)` gives the session's ID or null,
 * and `remove(machine, sessionId)` ends a session.
 */
export function createLiveTerminals({ call, find, remove }) {
  const live = new Map(); // machine id -> the one reader all viewers of that machine share

  async function read(t) {
    const area = (y) => ({
      format: 'vt', max_bytes: MAX_READ_BYTES, extra_cursor: true, extra_modes: true,
      area: { from: y === null ? { tag: 'active', x: 0, y: 0 } : { tag: 'screen', x: 0, y } },
    });
    const ask = async (y) => {
      try {
        return { y, ...await call(t.machine, t.session, 'format', area(y)) };
      } catch (err) {
        // The error is the only place Rex says how many rows there are.
        const last = /outside the terminal\b.*\b0 to (\d+)/.exec(err.message)?.[1];
        if (last === undefined) throw err;
        return { last: Number(last) };
      }
    };
    if (!t.size || Date.now() - t.sizeAt > SIZE_MAX_AGE_MS) {
      t.size = await call(t.machine, t.session, 'size');
      t.sizeAt = Date.now();
    }
    let reply = await ask(t.start);
    if (reply.last === undefined && (reply.id !== undefined || exceedsMaxLines(reply.content || '', MAX_LINES))) reply = await ask(1e9);
    if (reply.last !== undefined) reply = await ask(Math.max(0, reply.last + 1 - KEEP_LINES));
    if (reply.last !== undefined || reply.id !== undefined) reply = await ask(null);
    const rawContent = reply.content || '';
    const start = reply.y ?? 1e9;
    const rows = t.size.rows;
    const columns = t.size.columns;
    if (
      t.lastRaw !== undefined
      && rawContent === t.lastRaw
      && start === t.lastStart
      && rows === t.lastRows
      && columns === t.lastColumns
    ) {
      return { unchanged: true, start, lines: t.lines };
    }
    const lines = parseScreen(rawContent, rows).map((line) => JSON.stringify(line));
    t.lastRaw = rawContent;
    t.lastStart = start;
    t.lastRows = rows;
    t.lastColumns = columns;
    return { unchanged: false, start, lines };
  }

  const encode = ({ drop, keep, lines }, t) => `event: screen\ndata: {"drop":${drop},"keep":${keep},"columns":${Number(t.size.columns)},"lines":[${lines.join(',')}]}\n\n`;

  function send(t, res, text) {
    if (res.writableLength > MAX_UNSENT_BYTES) { t.viewers.delete(res); res.destroy(); } else res.write(text);
  }

  function end(t, error) {
    clearTimeout(t.timer);
    if (live.get(t.machine.id) === t) live.delete(t.machine.id);
    for (const res of t.viewers) res.end(`event: ended\ndata: ${JSON.stringify({ error })}\n\n`);
    t.viewers.clear();
  }

  async function tick(t) {
    clearTimeout(t.timer);
    if (t.reading) { t.again = true; return; }
    t.reading = true;
    t.again = false;
    const startedAt = Date.now();
    try {
      const { unchanged, start, lines } = await read(t);
      if (unchanged) {
        t.failures = 0;
      } else {
        const delta = screenDelta(t.lines, lines, start - t.start);
        const same = !delta.drop && delta.keep === lines.length && lines.length === t.lines.length;
        Object.assign(t, { start, lines, failures: 0 });
        if (!same) {
          t.changedAt = Date.now();
          for (const res of t.viewers) if (!t.fresh.has(res)) send(t, res, encode(delta, t));
        }
      }
      for (const res of t.fresh) if (t.viewers.has(res)) send(t, res, encode({ drop: 0, keep: 0, lines }, t));
      t.fresh.clear();
    } catch (err) {
      t.failures += 1;
      if (/session has no windows/.test(err.message)) {
        // After `exit` Rex keeps the empty session. Removing it lets the next start make a working one.
        await remove(t.machine, t.session).catch(() => {});
        end(t, 'The terminal closed.');
      } else if (t.failures >= 2) end(t, 'The terminal closed or stopped answering.');
    }
    t.reading = false;
    if (!t.viewers.size) return end(t);
    const now = Date.now();
    const quiet = now - t.changedAt;
    const pace = now - t.typedAt < 400 ? 12 : quiet < 2000 ? 50 : quiet < 30_000 ? 300 : 1000;
    // Reading through the CLI is slow and starts a process each time, so it rests longer than it works.
    t.timer = setTimeout(() => tick(t), t.again ? 0 : Math.max(pace, (now - startedAt) * 1.5));
  }

  /** Streams the machine's session to `res` as server-sent events until either side ends it. */
  async function watch(machine, req, res) {
    const session = live.get(machine.id)?.session || await find(machine);
    if (!session) return false;
    if (res.destroyed) return true;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    let t = live.get(machine.id);
    if (!t) {
      t = { machine, session, start: 1e9, lines: [], viewers: new Set(), fresh: new Set(), changedAt: Date.now(), typedAt: 0, failures: 0 };
      live.set(machine.id, t);
    }
    t.viewers.add(res);
    t.fresh.add(res);
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 25_000);
    res.on('close', () => {
      clearInterval(heartbeat);
      t.viewers.delete(res);
      t.fresh.delete(res);
      if (!t.viewers.size) end(t);
    });
    void tick(t);
    return true;
  }

  async function act(machine, method, args) {
    const t = live.get(machine.id);
    const session = t?.session || await find(machine);
    if (!session) throw new Error('The terminal is closed.');
    await call(machine, session, method, args);
    if (!t) return;
    t.changedAt = t.typedAt = Date.now();
    if (method === 'resize') t.sizeAt = 0;
    void tick(t);
  }

  return {
    watch,
    type: (machine, parts) => act(machine, 'input', { parts: checkInput(parts) }),
    resize: (machine, size) => act(machine, 'resize', checkSize(size)),
    close: () => { for (const t of [...live.values()]) end(t); },
  };
}
