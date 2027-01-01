// A small VT screen for the machine-page terminal. Shell output is applied here, then shown as the same
// [text, fg, bg, flags] lines the live terminal already sends to the browser.

export const BOLD = 1, DIM = 2, ITALIC = 4, UNDERLINE = 8, INVERSE = 16, STRIKE = 32, HIDDEN = 64, CURSOR = 128;

const ZERO_WIDTH_RE = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const isWide = (c) => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
  || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0x1f300 && c <= 0x1faff);
export const cellWidth = (char) => ZERO_WIDTH_RE.test(char) ? 0 : isWide(char.codePointAt(0)) ? 2 : 1;

const sgrHex = (rgb) => `#${rgb.map((v) => Math.min(255, Number(v) || 0).toString(16).padStart(2, '0')).join('')}`;

function applySgr(style, params) {
  const codes = (params || '0').split(';');
  const color = (i) => {
    const sub = codes[i].split(':');
    if (sub.length > 1) return [sub[1] === '5' ? Number(sub[2]) : sgrHex(sub.slice(-3)), i];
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

const blank = () => ({ ch: ' ', fg: null, bg: null, flags: 0, wide: false });
const copyCell = (cell) => ({ ch: cell.ch, fg: cell.fg, bg: cell.bg, flags: cell.flags, wide: cell.wide });

function emptyRow(columns) {
  return Array.from({ length: columns }, blank);
}

/** Turns a finished row of cells into the run list the browser draws. */
export function rowRuns(row, cursorColumn = -1) {
  const runs = [];
  for (let i = 0; i < row.length; i += 1) {
    const cell = row[i];
    if (cell.wide && cell.ch === '') continue;
    const flags = cell.flags | (i === cursorColumn ? CURSOR : 0);
    const last = runs[runs.length - 1];
    if (last && last[1] === cell.fg && last[2] === cell.bg && last[3] === flags && !(flags & CURSOR) && !(last[3] & CURSOR)) last[0] += cell.ch;
    else runs.push([cell.ch, cell.fg, cell.bg, flags]);
  }
  if (cursorColumn >= row.length) {
    if (cursorColumn > row.length) runs.push([' '.repeat(cursorColumn - row.length), null, null, 0]);
    runs.push([' ', null, null, CURSOR]);
  }
  while (runs.length) {
    const last = runs[runs.length - 1];
    if (last[2] !== null || (last[3] & CURSOR)) break;
    const trimmed = last[0].replace(/ +$/, '');
    if (trimmed) { last[0] = trimmed; break; }
    runs.pop();
  }
  return runs.length ? runs : [['', null, null, 0]];
}

const CSI_RE = /^\x1b\[([0-?]*)([ -/]*)([@-~])/;
const OSC_RE = /^\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)/;
const ESC_RE = /^\x1b([ -/]*[0-~])/;

/**
 * A terminal screen with scrollback. `write(text)` applies shell output; `lines()` is what the browser draws.
 */
export function createVtScreen({ columns = 80, rows = 24, scrollback = 600 } = {}) {
  const state = {
    columns, rows, scrollback,
    grid: Array.from({ length: rows }, () => emptyRow(columns)),
    history: [],
    x: 0, y: 0,
    saved: null,
    style: { fg: null, bg: null, flags: 0 },
    wrap: true,
    insert: false,
    origin: false,
    cursorShown: true,
    top: 0, bottom: rows - 1,
    pending: '',
    oscCwd: null,
    oscTitle: null,
    alt: null,
  };

  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const cell = () => state.grid[state.y][state.x];

  function scrollUp(count = 1) {
    for (let n = 0; n < count; n += 1) {
      const gone = state.grid[state.top];
      if (state.top === 0 && !state.alt) {
        state.history.push(gone);
        if (state.history.length > state.scrollback) state.history.shift();
      }
      state.grid.splice(state.top, 1);
      state.grid.splice(state.bottom, 0, emptyRow(state.columns));
    }
  }

  function scrollDown(count = 1) {
    for (let n = 0; n < count; n += 1) {
      state.grid.splice(state.bottom, 1);
      state.grid.splice(state.top, 0, emptyRow(state.columns));
    }
  }

  function newline() {
    if (state.y === state.bottom) scrollUp(1);
    else state.y = clamp(state.y + 1, 0, state.rows - 1);
  }

  function put(char) {
    const width = cellWidth(char);
    if (width === 0) {
      const prev = state.x > 0 ? state.grid[state.y][state.x - 1] : cell();
      if (prev.ch) prev.ch += char;
      return;
    }
    if (state.x + width > state.columns) {
      if (state.wrap) { state.x = 0; newline(); }
      else state.x = state.columns - width;
    }
    if (state.insert) {
      const row = state.grid[state.y];
      for (let n = 0; n < width; n += 1) row.splice(state.columns - 1, 1);
      for (let n = 0; n < width; n += 1) row.splice(state.x, 0, blank());
    }
    const dest = cell();
    dest.ch = char;
    dest.fg = state.style.fg;
    dest.bg = state.style.bg;
    dest.flags = state.style.flags;
    dest.wide = width === 2;
    if (width === 2 && state.x + 1 < state.columns) {
      const next = state.grid[state.y][state.x + 1];
      next.ch = '';
      next.fg = dest.fg;
      next.bg = dest.bg;
      next.flags = dest.flags;
      next.wide = true;
    }
    state.x += width;
    if (state.x >= state.columns) {
      if (state.wrap) { state.x = state.columns; }
      else state.x = state.columns - 1;
    }
  }

  function eraseCells(row, from, to) {
    for (let i = from; i < to && i < row.length; i += 1) row[i] = blank();
  }

  function csi(params, _inter, final) {
    const raw = params.startsWith('?') ? params.slice(1) : params;
    const nums = raw.split(';').map((p) => (p === '' ? 0 : Number(p)));
    const n = (i = 0, fallback = 1) => (nums[i] ? nums[i] : fallback);
    const priv = params.startsWith('?');
    if (final === 'm' && !priv) return applySgr(state.style, params);
    if (final === 'H' || final === 'f') {
      const row = n(0, 1) - 1;
      const col = n(1, 1) - 1;
      state.y = clamp((state.origin ? state.top : 0) + row, 0, state.rows - 1);
      state.x = clamp(col, 0, state.columns - 1);
      return;
    }
    if (final === 'A') { state.y = clamp(state.y - n(), 0, state.rows - 1); return; }
    if (final === 'B') { state.y = clamp(state.y + n(), 0, state.rows - 1); return; }
    if (final === 'C') { state.x = clamp(state.x + n(), 0, state.columns - 1); return; }
    if (final === 'D') { state.x = clamp(state.x - n(), 0, state.columns - 1); return; }
    if (final === 'E') { state.y = clamp(state.y + n(), 0, state.rows - 1); state.x = 0; return; }
    if (final === 'F') { state.y = clamp(state.y - n(), 0, state.rows - 1); state.x = 0; return; }
    if (final === 'G' || final === '`') { state.x = clamp(n() - 1, 0, state.columns - 1); return; }
    if (final === 'd') { state.y = clamp(n() - 1, 0, state.rows - 1); return; }
    if (final === 'J') {
      const mode = nums[0] || 0;
      if (mode === 0) {
        eraseCells(state.grid[state.y], state.x, state.columns);
        for (let y = state.y + 1; y < state.rows; y += 1) state.grid[y] = emptyRow(state.columns);
      } else if (mode === 1) {
        for (let y = 0; y < state.y; y += 1) state.grid[y] = emptyRow(state.columns);
        eraseCells(state.grid[state.y], 0, state.x + 1);
      } else {
        state.grid = Array.from({ length: state.rows }, () => emptyRow(state.columns));
      }
      return;
    }
    if (final === 'K') {
      const mode = nums[0] || 0;
      if (mode === 0) eraseCells(state.grid[state.y], Math.min(state.x, state.columns - 1), state.columns);
      else if (mode === 1) eraseCells(state.grid[state.y], 0, Math.min(state.x + 1, state.columns));
      else eraseCells(state.grid[state.y], 0, state.columns);
      return;
    }
    if (final === 'X') {
      eraseCells(state.grid[state.y], state.x, state.x + n());
      return;
    }
    if (final === 'P') {
      const row = state.grid[state.y];
      row.splice(state.x, n());
      while (row.length < state.columns) row.push(blank());
      return;
    }
    if (final === '@') {
      const row = state.grid[state.y];
      for (let i = 0; i < n(); i += 1) row.splice(state.x, 0, blank());
      row.length = state.columns;
      return;
    }
    if (final === 'L') {
      for (let i = 0; i < n(); i += 1) {
        state.grid.splice(state.bottom, 1);
        state.grid.splice(state.y, 0, emptyRow(state.columns));
      }
      return;
    }
    if (final === 'M') {
      for (let i = 0; i < n(); i += 1) {
        state.grid.splice(state.y, 1);
        state.grid.splice(state.bottom, 0, emptyRow(state.columns));
      }
      return;
    }
    if (final === 'S') { scrollUp(n()); return; }
    if (final === 'T') { scrollDown(n()); return; }
    if (final === 'r') {
      state.top = clamp(n(0, 1) - 1, 0, state.rows - 1);
      state.bottom = clamp(n(1, state.rows) - 1, 0, state.rows - 1);
      if (state.bottom < state.top) [state.top, state.bottom] = [0, state.rows - 1];
      state.x = 0;
      state.y = state.origin ? state.top : 0;
      return;
    }
    if (final === 's') { state.saved = { x: state.x, y: state.y, style: { ...state.style } }; return; }
    if (final === 'u') {
      if (!state.saved) return;
      state.x = state.saved.x;
      state.y = state.saved.y;
      state.style = { ...state.saved.style };
      return;
    }
    if (final === 'h' || final === 'l') {
      const on = final === 'h';
      for (const code of nums) {
        if (priv && code === 25) state.cursorShown = on;
        else if (priv && code === 7) state.wrap = on;
        else if (priv && (code === 1049 || code === 47 || code === 1047)) setAlt(on);
        else if (!priv && code === 4) state.insert = on;
        else if (!priv && code === 6) state.origin = on;
      }
    }
  }

  function setAlt(on) {
    if (on && !state.alt) {
      state.alt = { grid: state.grid, history: state.history, x: state.x, y: state.y };
      state.grid = Array.from({ length: state.rows }, () => emptyRow(state.columns));
      state.history = [];
      state.x = 0;
      state.y = 0;
    } else if (!on && state.alt) {
      state.grid = state.alt.grid;
      state.history = state.alt.history;
      state.x = state.alt.x;
      state.y = state.alt.y;
      state.alt = null;
    }
  }

  function esc(final) {
    if (final === '7') state.saved = { x: state.x, y: state.y, style: { ...state.style } };
    else if (final === '8' && state.saved) {
      state.x = state.saved.x;
      state.y = state.saved.y;
      state.style = { ...state.saved.style };
    } else if (final === 'D') newline();
    else if (final === 'E') { state.x = 0; newline(); }
    else if (final === 'M') {
      if (state.y === state.top) scrollDown(1);
      else state.y = clamp(state.y - 1, 0, state.rows - 1);
    } else if (final === 'c') reset();
  }

  function osc(body) {
    const cut = body.indexOf(';');
    if (cut < 0) return;
    const code = body.slice(0, cut);
    const value = body.slice(cut + 1);
    if (code === '0' || code === '2') state.oscTitle = value;
    else if (code === '7') state.oscCwd = value;
  }

  function reset() {
    state.grid = Array.from({ length: state.rows }, () => emptyRow(state.columns));
    state.history = [];
    state.x = 0;
    state.y = 0;
    state.style = { fg: null, bg: null, flags: 0 };
    state.wrap = true;
    state.insert = false;
    state.origin = false;
    state.cursorShown = true;
    state.top = 0;
    state.bottom = state.rows - 1;
    state.alt = null;
  }

  function write(text) {
    state.pending += String(text ?? '');
    let i = 0;
    const s = state.pending;
    while (i < s.length) {
      const rest = s.slice(i);
      if (rest[0] === '\x1b') {
        const oscMatch = OSC_RE.exec(rest);
        if (oscMatch) { osc(oscMatch[1]); i += oscMatch[0].length; continue; }
        if (rest.startsWith('\x1b]') && !rest.includes('\x07') && !rest.includes('\x1b\\')) break;
        const csiMatch = CSI_RE.exec(rest);
        if (csiMatch) { csi(csiMatch[1], csiMatch[2], csiMatch[3]); i += csiMatch[0].length; continue; }
        if (rest.startsWith('\x1b[') && rest.length < 32 && !/[@-~]/.test(rest.slice(2))) break;
        const escMatch = ESC_RE.exec(rest);
        if (escMatch) { esc(escMatch[1].slice(-1)); i += escMatch[0].length; continue; }
        if (rest.length === 1) break;
        i += 1;
        continue;
      }
      const ch = rest[0];
      if (ch === '\n') { newline(); i += 1; continue; }
      if (ch === '\r') { state.x = 0; i += 1; continue; }
      if (ch === '\b') { state.x = clamp(state.x - 1, 0, state.columns - 1); i += 1; continue; }
      if (ch === '\t') { state.x = clamp((Math.floor(state.x / 8) + 1) * 8, 0, state.columns - 1); i += 1; continue; }
      if (ch === '\x07' || ch < ' ') { i += 1; continue; }
      const point = s.codePointAt(i);
      const char = String.fromCodePoint(point);
      put(char);
      i += char.length;
    }
    state.pending = s.slice(i);
    if (state.x >= state.columns) state.x = state.columns - 1;
  }

  function fitRow(row, width) {
    const next = (row || []).slice(0, width).map(copyCell);
    while (next.length < width) next.push(blank());
    return next;
  }

  function resize(columns, rows) {
    columns = clamp(columns, 20, 500);
    rows = clamp(rows, 5, 200);
    if (columns === state.columns && rows === state.rows) return;
    if (columns !== state.columns) {
      state.history = state.history.map((row) => fitRow(row, columns));
    }
    let grid = state.grid.map((row) => fitRow(row, columns));
    if (rows < state.rows) {
      // Keep the cursor on screen. Rows that leave the top become scrollback; blank rows
      // dropped from the bottom are discarded, or a shrink would park the prompt under empty lines.
      const overflow = Math.max(0, state.y - (rows - 1));
      if (overflow && !state.alt) {
        for (let i = 0; i < overflow; i += 1) {
          state.history.push(grid[i]);
          if (state.history.length > state.scrollback) state.history.shift();
        }
      }
      grid = grid.slice(overflow, overflow + rows);
    }
    while (grid.length < rows) grid.push(emptyRow(columns));
    state.grid = grid;
    state.columns = columns;
    state.rows = rows;
    state.top = 0;
    state.bottom = rows - 1;
    state.x = clamp(state.x, 0, columns - 1);
    state.y = clamp(state.y, 0, rows - 1);
  }

  function lines() {
    const out = [];
    for (const row of state.history) out.push(rowRuns(row));
    let end = state.rows;
    while (end > 1 && end - 1 > state.y && state.grid[end - 1].every((c) => c.ch === ' ' && c.bg === null)) end -= 1;
    for (let y = 0; y < end; y += 1) {
      const cursor = state.cursorShown && y === state.y ? Math.min(state.x, state.columns - 1) : -1;
      out.push(rowRuns(state.grid[y], cursor));
    }
    return out;
  }

  return {
    write,
    resize,
    lines,
    reset,
    get columns() { return state.columns; },
    get rows() { return state.rows; },
    get cursor() { return { x: state.x, y: state.y, shown: state.cursorShown }; },
    get osc() { return { cwd: state.oscCwd, title: state.oscTitle }; },
  };
}

const KEY_BYTES = {
  enter: '\r', tab: '\t', escape: '\x1b', backspace: '\x7f', delete: '\x1b[3~',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  home: '\x1b[H', end: '\x1b[F', page_up: '\x1b[5~', page_down: '\x1b[6~', space: ' ',
};

/** Bytes to send to the shell for checked input parts. Never logged. */
export function encodeInput(parts) {
  let out = '';
  for (const part of parts) {
    if (part.text) out += part.text;
    else if (part.paste) out += part.paste;
    else if (part.key) {
      const bits = part.key.split('+');
      const name = bits.pop();
      const ctrl = bits.includes('ctrl');
      const alt = bits.includes('alt');
      let seq = KEY_BYTES[name] ?? (name.length === 1 ? name : '');
      if (ctrl && name.length === 1) seq = String.fromCharCode(name.toUpperCase().charCodeAt(0) & 31);
      if (alt) seq = `\x1b${seq}`;
      out += seq;
    }
  }
  return out;
}
