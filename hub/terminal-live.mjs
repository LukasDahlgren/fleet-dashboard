// The terminal inside Fleet: shows the machine's own shell and types into it.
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
const META_MAX_AGE_MS = 2000;
const MAX_CWD = 4096;
const MAX_TITLE = 200;
const MAX_DISPLAY_CWD = 48;
const KEY_RE = /^(?:(?:ctrl|alt|shift)\+){0,3}(?:[a-z]|enter|tab|escape|backspace|delete|up|down|left|right|home|end|page_up|page_down|space)$/;
// Rex keeps an empty/failed session around after its tab exits or fails; removing it lets the next start make a clean one.
const DEAD_SESSION_RE = /session has no (?:windows|terminal|blocks)|block target default not found/i;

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
export function ownAddresses() {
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

/* ---------- Where it is ---------- */

const OSC_META_RE = /\x1b\](0|2|7);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
// Characters that reorder the text around them, which could make a title or path read as another one.
const BIDI_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const HOME_RE = /^(?:\/(?:Users|home)\/(?!Shared(?:\/|$))[^/]+|\/root|[A-Z]:\\Users\\(?!Public(?:\\|$))[^\\]+)(?=[\\/]|$)/;

/** Percent-decodes what is valid and keeps the rest, since some shells don't encode a `%` in a folder's name. */
function decodePath(text) {
  try { return decodeURIComponent(text); } catch {}
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
}

/** The absolute path in a file:// URL, or a plain absolute path, in the form its own system uses. Null for anything else. */
function normalizeCwd(value) {
  if (typeof value !== 'string' || value.length > MAX_CWD * 3) return null;
  let path = value;
  const [, scheme, host, rest] = /^(file|kitty-shell-cwd):\/\/([^/]*)(.*)$/is.exec(value) || [];
  if (scheme) {
    path = /^[a-z]:$/i.test(host) ? host + rest : rest;
    if (scheme.toLowerCase() === 'file') path = decodePath(path);
    // Windows' address of a folder inside WSL: the first part names the distribution.
    if (/^wsl(?:\.localhost|\$|%24)$/i.test(host)) path = path.replace(/^\/[^/]+/, '') || '/';
  }
  // It ends up on the clipboard and may be pasted into a shell, so nothing that could press Enter gets through.
  if (!path || path.length > MAX_CWD || CONTROL_RE.test(path)) return null;
  const drive = /^\/?([a-z]):(?=[\\/]|$)(.*)$/is.exec(path);
  if (drive) return `${drive[1].toUpperCase()}:\\${drive[2].split(/[\\/]+/).filter(Boolean).join('\\')}`;
  if (path.startsWith('\\\\')) return path;
  return path.startsWith('/') ? path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1') : null;
}

function cleanTitle(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(BIDI_RE, '').replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return [...text].slice(0, MAX_TITLE).join('') || null;
}

/** A path short enough to show: `~` for the home folder, and `…` for folders in the middle of a long one. */
export function formatDisplayCwd(cwd, { home, max = MAX_DISPLAY_CWD } = {}) {
  if (typeof cwd !== 'string' || !cwd) return null;
  const sep = /^(?:[a-z]:)?\\/i.test(cwd) ? '\\' : '/';
  const base = normalizeCwd(home) || HOME_RE.exec(cwd)?.[0];
  const inHome = base && base.length > 1 && (cwd === base || cwd.startsWith(base + sep));
  const path = (inHome ? `~${cwd.slice(base.length)}` : cwd).replace(BIDI_RE, '');
  if (path.length <= max) return path;
  const [first, ...parts] = path.split(sep);
  let tail = parts.pop() ?? '';
  while (parts.length && first.length + tail.length + parts.at(-1).length + 4 <= max) tail = parts.pop() + sep + tail;
  return parts.length ? [first, '…', tail].join(sep) : path;
}

/** The working directory (OSC 7) and window title (OSC 0 or 2) last set in `vt` output. Null for what isn't there. */
export function parseOscMeta(content, { home } = {}) {
  let cwd = null;
  let title = null;
  for (const [, code, value] of String(content ?? '').matchAll(OSC_META_RE)) {
    if (code === '7') cwd = normalizeCwd(value); else title = cleanTitle(value);
  }
  return { cwd, displayCwd: formatDisplayCwd(cwd, { home }), title };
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

const NO_META = JSON.stringify({ cwd: null, displayCwd: null, title: null });

/**
 * `snapshot(machine)` reads the shell screen, `find(machine)` gives the session's ID or null,
 * `open(machine)` starts the shell, `remove(machine)` ends it, `type`/`resize` talk to it, and
 * `reset(machine)` drops cached state for a refresh. A fake Rex `call`/`format` backend still works in tests.
 */
export function createLiveTerminals({ snapshot, call, find, open, remove, reset, type, resize }) {
  const live = new Map(); // machine id -> the one reader all viewers of that machine share
  const restarting = new Map(); // machine id -> in-flight restart Promise

  async function read(t) {
    if (snapshot) {
      const snap = await snapshot(t.machine);
      t.size = { columns: snap.columns, rows: snap.rows };
      t.osc = { cwd: snap.cwd || null, title: snap.title || null };
      t.seen.home = snap.home || t.seen.home;
      const lines = (snap.lines || []).map((line) => JSON.stringify(line));
      const rawContent = lines.join('\n');
      if (t.lastRaw !== undefined && rawContent === t.lastRaw && snap.columns === t.lastColumns && snap.rows === t.lastRows) {
        return { unchanged: true, start: 0, lines: t.lines };
      }
      t.lastRaw = rawContent;
      t.lastColumns = snap.columns;
      t.lastRows = snap.rows;
      return { unchanged: false, start: 0, lines };
    }
    const area = (y) => ({
      format: 'vt', max_bytes: MAX_READ_BYTES, extra_cursor: true, extra_modes: true, extra_pwd: true,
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
    t.osc = parseOscMeta(rawContent);
    t.lastRaw = rawContent;
    t.lastStart = start;
    t.lastRows = rows;
    t.lastColumns = columns;
    return { unchanged: false, start, lines };
  }

  const encode = ({ drop, keep, lines }, t) => `event: screen\ndata: {"drop":${drop},"keep":${keep},"columns":${Number(t.size.columns)},"lines":[${lines.join(',')}]}\n\n`;

  function send(t, res, text) {
    if (res.destroyed || res.writableEnded) { t.viewers.delete(res); t.fresh.delete(res); return; }
    if (res.writableLength > MAX_UNSENT_BYTES) { t.viewers.delete(res); t.fresh.delete(res); res.destroy(); } else res.write(text);
  }

  const encodeMeta = (t) => `event: meta\ndata: ${t.meta}\n\n`;

  /** Tells viewers where the terminal is, when that changed. A title or folder a program reports goes before what Rex sees itself. */
  function updateMeta(t) {
    const cwd = t.osc.cwd || t.seen.cwd;
    const title = t.osc.title || t.seen.title;
    const meta = JSON.stringify({ cwd, displayCwd: formatDisplayCwd(cwd, { home: t.seen.home }), title });
    if (meta === (t.meta ?? NO_META)) return;
    t.meta = meta;
    for (const res of t.viewers) if (!t.fresh.has(res)) send(t, res, encodeMeta(t));
  }

  /**
   * Asks Rex for the title, which its `vt` output leaves out, and for the folder of the program in front, since many
   * shells never send OSC 7. Runs beside the reading, so it can't hold up the screen, and keeps the last answer on errors.
   */
  async function look(t) {
    if (snapshot || !call || t.looking || Date.now() - t.seenAt < META_MAX_AGE_MS) return;
    t.looking = true;
    const ask = async (method) => { try { return await call(t.machine, t.session, method); } catch { return null; } };
    const [title, process] = await Promise.all([ask('title'), ask('process')]);
    t.looking = false;
    t.seenAt = Date.now();
    if (title) t.seen.title = cleanTitle(title.title);
    if (process) {
      // Another user's program, as under sudo, hides its folder. The shell that started it doesn't.
      const from = [process.foreground, ...(process.ancestors || []), process.child].find((p) => p?.cwd);
      Object.assign(t.seen, { cwd: normalizeCwd(from?.cwd), home: process.home });
    }
    if (live.get(t.machine.id) === t) updateMeta(t);
  }

  function end(t, error) {
    clearTimeout(t.timer);
    if (live.get(t.machine.id) === t) live.delete(t.machine.id);
    for (const res of t.viewers) {
      if (!res.destroyed && !res.writableEnded) res.end(`event: ended\ndata: ${JSON.stringify({ error })}\n\n`);
    }
    t.viewers.clear();
    t.fresh.clear();
  }

  async function tick(t) {
    clearTimeout(t.timer);
    if (t.reading) { t.again = true; return; }
    t.reading = true;
    t.again = false;
    const gen = t.gen;
    const startedAt = Date.now();
    void look(t);
    try {
      const { unchanged, start, lines } = await read(t);
      if (t.gen === gen) {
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
        updateMeta(t);
        for (const res of t.fresh) {
          if (t.viewers.has(res)) send(t, res, encode({ drop: 0, keep: 0, lines }, t));
          if (t.meta && t.viewers.has(res)) send(t, res, encodeMeta(t));
        }
        t.fresh.clear();
      }
    } catch (err) {
      if (t.gen === gen) {
        t.failures += 1;
        if (DEAD_SESSION_RE.test(err.message) || /terminal closed/i.test(err.message)) {
          // After `exit` the shell is gone. Removing it lets the next start make a working one.
          await remove(t.machine, t.session).catch(() => {});
          reset?.(t.machine);
          end(t, 'The terminal closed.');
        } else if (t.failures >= 2) {
          console.error(`[terminal] ${t.machine.id}: ${err.message}`);
          end(t, 'The terminal closed or stopped answering.');
        }
      }
    }
    t.reading = false;
    if (!t.viewers.size) return end(t);
    const now = Date.now();
    const quiet = now - t.changedAt;
    const pace = now - t.typedAt < 400 ? 12 : quiet < 2000 ? 50 : quiet < 30_000 ? 300 : 1000;
    // Reading through the CLI is slow and starts a process each time, so it rests longer than it works.
    // Don't sleep long when retrying an initial failure or while a fresh viewer is still waiting.
    const delay = t.again || t.gen !== gen ? 0
      : t.failures > 0 || t.fresh.size > 0 ? Math.min(400, Math.max(pace, (now - startedAt) * 1.5))
      : Math.max(pace, (now - startedAt) * 1.5);
    t.timer = setTimeout(() => tick(t), delay);
  }

  /** Streams the machine's session to `res` as server-sent events until either side ends it. */
  async function watch(machine, req, res, { fresh = false } = {}) {
    const existing = live.get(machine.id);
    if (fresh) {
      if (existing) existing.gen += 1;
      reset?.(machine);
    }
    let session = fresh ? await find(machine) : (existing?.session || await find(machine));
    if (!session && open) {
      await open(machine);
      session = await find(machine);
    }
    if (!session) {
      if (fresh && existing) end(existing, 'The terminal closed.');
      return false;
    }
    if (res.destroyed) return true;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
    let t = live.get(machine.id);
    if (t && t.session !== session) {
      end(t, 'The terminal restarted.');
      t = null;
    }
    if (!t) {
      t = { machine, session, gen: 0, start: 1e9, lines: [], viewers: new Set(), fresh: new Set(), changedAt: Date.now(), typedAt: 0, failures: 0, osc: {}, seen: { cwd: null, title: null }, seenAt: 0 };
      live.set(machine.id, t);
    } else if (fresh) {
      t.gen += 1;
      t.start = 1e9;
      t.sizeAt = 0;
      t.seenAt = 0;
      t.lastRaw = undefined;
      t.failures = 0;
    }
    t.viewers.add(res);
    if (!fresh && t.size && t.lastRaw !== undefined) {
      send(t, res, encode({ drop: 0, keep: 0, lines: t.lines }, t));
      if (t.meta) send(t, res, encodeMeta(t));
    } else {
      t.fresh.add(res);
    }
    const heartbeat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n'); }, 25_000);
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
    let session = t?.session || await find(machine);
    if (!session && open) {
      await open(machine);
      session = await find(machine);
    }
    if (!session) throw new Error('The terminal is closed.');
    if (method === 'input' && type) await type(machine, args.parts);
    else if (method === 'resize' && resize) await resize(machine, args);
    else await call(machine, session, method, args);
    if (!t) return;
    t.changedAt = t.typedAt = Date.now();
    if (method === 'resize') t.sizeAt = 0;
    void tick(t);
  }

  /** Kills the machine's shell (if any) and starts a fresh one. */
  function restart(machine) {
    if (!open) return Promise.reject(new Error('Terminal restart is not available.'));
    if (restarting.has(machine.id)) return restarting.get(machine.id);
    const job = (async () => {
      const existing = live.get(machine.id);
      if (existing) end(existing, 'The terminal restarted.');
      reset?.(machine);
      const session = await find(machine).catch(() => existing?.session || null);
      if (session) {
        await remove(machine, session).catch((err) => {
          console.error(`[terminal] ${machine.id}: kill failed: ${err?.message || err}`);
        });
      }
      reset?.(machine);
      return await open(machine);
    })().finally(() => restarting.delete(machine.id));
    restarting.set(machine.id, job);
    return job;
  }

  return {
    watch,
    restart,
    type: (machine, parts) => act(machine, 'input', { parts: checkInput(parts) }),
    resize: (machine, size) => act(machine, 'resize', checkSize(size)),
    close: () => { for (const t of [...live.values()]) end(t); },
  };
}
