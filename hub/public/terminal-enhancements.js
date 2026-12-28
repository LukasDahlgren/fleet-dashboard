// Extras for the terminal inside Fleet: where it is, search in the scrollback, and the machine's other sessions.
//
// Everything here lives next to Fleet's own nodes and never changes the lines in `.term-out`, because the Hub
// says which of those to drop and keep by counting them. Matches are drawn with the CSS Custom Highlight API.
const MATCH = 'fleet-term-match';
const CURRENT = 'fleet-term-current';
const COPIED_MS = 1400;
const REX_LINK_RE = /^rex:\/\/session\/session:[0-9a-f-]{36}$/;
const ICONS = {
  folder: '<path d="M3.5 7A1.5 1.5 0 0 1 5 5.500h4.200l2 2.500H19A1.500 1.500 0 0 1 20.500 9.500v8A1.500 1.500 0 0 1 19 19H5a1.500 1.500 0 0 1-1.500-1.500z"/>',
  check: '<path d="m5 12.500 4.500 4.500L19 7.500"/>',
  search: '<circle cx="11" cy="11" r="6.500"/><path d="m20 20-4.200-4.200"/>',
  layers: '<path d="m12 4 8.500 4.500L12 13 3.500 8.500z"/><path d="m3.500 12.500 8.500 4.500 8.500-4.500M3.500 16.500 12 21l8.500-4.500"/>',
  up: '<path d="m6 14.500 6-6 6 6"/>',
  down: '<path d="m6 9.500 6 6 6-6"/>',
  close: '<path d="m6.500 6.500 11 11M17.500 6.500l-11 11"/>',
  external: '<path d="M14 5h5v5"/><path d="M10 14 19 5"/><path d="M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>',
};

/* ---------- Without the page ---------- */

/** A case-insensitive matcher for plain text, or null for an empty query. */
export function searchPattern(query) {
  return query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'giu') : null;
}

/** Where `pattern` is in `text`, as [start, end] pairs. */
export function findInLine(text, pattern) {
  return [...text.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]);
}

/** Splits a path so the last folder can stay readable when there is no room for the rest. */
export function splitPath(path) {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
  return at < path.length ? [path.slice(0, at), path.slice(at)] : ['', path];
}

/** The title when it says more than the folder shown next to it. Shells often repeat the folder there. */
export function usefulTitle({ cwd, displayCwd, title } = {}) {
  if (!title) return '';
  const name = cwd ? splitPath(cwd)[1] : '';
  return [cwd, displayCwd, name].some((s) => s && title.endsWith(s)) ? '' : title;
}

/* ---------- In the page ---------- */

function make(tag, className, attrs = {}, ...children) {
  const el = document.createElement(tag);
  el.className = className;
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  el.append(...children);
  return el;
}

function icon(name) {
  const box = document.createElement('template');
  box.innerHTML = `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  return box.content.firstChild;
}

const tool = (name, label, cls = '') => make('button', `term-tool ${cls}`, { type: 'button', 'aria-label': label, title: label }, icon(name));

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  // Fleet opened over plain http has no clipboard API.
  const focused = document.activeElement;
  const field = make('textarea', '', { readonly: '', style: 'position:fixed;top:0;opacity:0' });
  field.value = text;
  document.body.append(field);
  field.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  field.remove();
  focused?.focus({ preventScroll: true });
  return ok;
}

/** Ranges in `line` for [start, end] pairs that are in order, however many spans its text is split into. */
function lineRanges(line, spans) {
  const nodes = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let node = nodes.nextNode();
  let from = 0;
  const seek = (offset, atEnd) => {
    while (from + node.length < offset || (!atEnd && from + node.length === offset)) { from += node.length; node = nodes.nextNode(); }
    return [node, offset - from];
  };
  return spans.map(([start, end]) => {
    const [startContainer, startOffset] = seek(start, false);
    const [endContainer, endOffset] = seek(end, true);
    return new StaticRange({ startContainer, startOffset, endContainer, endOffset });
  });
}

/**
 * Adds the extras to a terminal. `termEl` is Fleet's `.term`, `outEl` its `.term-out`, and `barEl` the bar the buttons
 * go in, which may come later through mount(). `onSelectSession(session, event)` returns true when it opened the
 * session itself; otherwise the session's own rex:// link does.
 */
export function attachTerminalEnhancements({ termEl, barEl = null, outEl = termEl.querySelector('.term-out'), onSelectSession } = {}) {
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  const listening = new AbortController();
  const { signal } = listening;
  const focusTerminal = () => termEl.querySelector('.term-in')?.focus({ preventScroll: true });
  // Buttons that shouldn't take the focus, and with it the phone's keyboard, away from what is being typed in.
  const keepFocus = (el) => el.addEventListener('mousedown', (e) => e.preventDefault());

  /* The buttons in the bar */
  const root = make('div', 'term-enh');
  const title = make('span', 'term-enh-title');
  const sessionsBtn = make('button', 'term-enh-pill term-enh-sessions', { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  const cwdBtn = make('button', 'term-enh-pill term-enh-cwd', { type: 'button' });
  const searchBtn = tool('search', `Search (${apple ? '⌘' : 'Ctrl+'}F)`, 'term-enh-search-btn');
  const copied = make('span', 'term-enh-sr', { role: 'status' });
  title.hidden = sessionsBtn.hidden = cwdBtn.hidden = true;
  searchBtn.setAttribute('aria-pressed', 'false');
  root.append(title, sessionsBtn, cwdBtn, searchBtn, copied);

  /** Puts the buttons in another bar, such as when the terminal fills the window. */
  function mount(bar) {
    if (!bar || root.parentNode === bar) return;
    closeSessions();
    bar.insertBefore(root, bar.querySelector(':scope > .term-tool'));
  }

  /* ----- Folder and title ----- */
  let meta = {};
  let copiedTimer = 0;

  function drawCwd(note = '') {
    const [head, tail] = splitPath(meta.displayCwd || meta.cwd || '');
    cwdBtn.hidden = !meta.cwd;
    cwdBtn.title = `${meta.cwd}\nClick to copy`;
    cwdBtn.setAttribute('aria-label', `Folder ${meta.cwd}. Copy path`);
    cwdBtn.classList.toggle('is-copied', note === 'Copied');
    cwdBtn.replaceChildren(icon(note === 'Copied' ? 'check' : 'folder'),
      ...(note ? [make('span', 'term-enh-tail', {}, note)] : [make('span', 'term-enh-head', {}, head), make('span', 'term-enh-tail', {}, tail)]));
    copied.textContent = note;
  }

  function updateMeta(next) {
    const { cwd = null, displayCwd = null, title: name = null } = next || {};
    if (cwd === meta.cwd && displayCwd === meta.displayCwd && name === meta.title) return;
    meta = { cwd, displayCwd, title: name };
    title.textContent = title.title = usefulTitle(meta);
    title.hidden = !title.textContent;
    clearTimeout(copiedTimer);
    drawCwd();
  }

  keepFocus(cwdBtn);
  cwdBtn.addEventListener('click', async () => {
    const ok = await copyText(meta.cwd);
    if (signal.aborted) return;
    clearTimeout(copiedTimer);
    drawCwd(ok ? 'Copied' : 'Not copied');
    copiedTimer = setTimeout(drawCwd, COPIED_MS);
  });

  /* ----- Search ----- */
  const field = make('input', 'term-search-field', { type: 'text', placeholder: 'Search', 'aria-label': 'Search in the terminal', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search' });
  const count = make('span', 'term-search-count', { role: 'status' });
  const prevBtn = tool('up', 'Previous match (Shift+Enter)');
  const nextBtn = tool('down', 'Next match (Enter)');
  const closeBtn = tool('close', 'Close search (Esc)');
  const bar = make('div', 'term-search', { role: 'search' }, icon('search'), field, count, prevBtn, nextBtn, closeBtn);
  bar.hidden = true;
  termEl.append(bar);

  const canHighlight = typeof Highlight === 'function' && Boolean(CSS.highlights);
  let pattern = null;
  let found = new WeakMap(); // line -> its text and matches. The Hub replaces changed lines, so most stay valid.
  let matches = [];
  let current = null;
  let marked = [];           // lines with a class, in browsers that can't highlight text
  let frame = 0;

  function draw() {
    const at = matches.indexOf(current);
    count.textContent = !pattern ? '' : matches.length ? `${at + 1} / ${matches.length}` : '0 matches';
    bar.classList.toggle('is-empty', Boolean(pattern) && !matches.length);
    prevBtn.disabled = nextBtn.disabled = !matches.length;
    if (canHighlight) {
      CSS.highlights.delete(MATCH);
      CSS.highlights.delete(CURRENT);
      if (!matches.length) return;
      const all = new Highlight();
      for (const m of matches) if (m !== current) all.add(m.range);
      const one = new Highlight(current.range);
      one.priority = 1;
      CSS.highlights.set(MATCH, all);
      CSS.highlights.set(CURRENT, one);
      return;
    }
    for (const line of marked) line.classList.remove('term-hit', 'term-hit-current');
    marked = [...new Set(matches.map((m) => m.line))];
    for (const line of marked) line.classList.add('term-hit');
    current?.line.classList.add('term-hit-current');
  }

  function scan() {
    matches = [];
    if (!pattern) return;
    for (const [row, line] of [...outEl.children].entries()) {
      const text = line.textContent;
      let entry = found.get(line);
      if (entry?.text !== text) {
        const spans = findInLine(text, pattern);
        const ranges = spans.length ? lineRanges(line, spans) : [];
        entry = { text, matches: spans.map(([start], i) => ({ line, start, range: ranges[i] })) };
        found.set(line, entry);
      }
      for (const m of entry.matches) { m.row = row; matches.push(m); }
    }
  }

  const firstFrom = (row, start) => matches.find((m) => m.row > row || (m.row === row && m.start >= start)) || matches.at(-1) || null;

  function reveal() {
    if (!current) return;
    const { startContainer, startOffset, endContainer, endOffset } = current.range;
    const range = document.createRange();
    range.setStart(startContainer, startOffset);
    range.setEnd(endContainer, endOffset);
    const at = range.getBoundingClientRect();
    const view = outEl.getBoundingClientRect();
    const covered = bar.offsetTop + bar.offsetHeight + 4; // by the search bar, which floats over the first lines
    const to = {};
    if (at.top < view.top + covered || at.bottom > view.bottom - 8) to.top = outEl.scrollTop + at.top - view.top - outEl.clientHeight / 2;
    if (at.left < view.left + 8 || at.right > view.right - 8) to.left = outEl.scrollLeft + at.left - view.left - outEl.clientWidth / 3;
    if (to.top === undefined && to.left === undefined) return;
    outEl.scrollTo({ ...to, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  /** Searches for what is in the field, from the current match or else from the first line in view. */
  function search() {
    pattern = searchPattern(field.value);
    found = new WeakMap();
    let from = current && [current.row, current.start];
    if (!from) {
      const top = outEl.getBoundingClientRect().top;
      from = [[...outEl.children].findIndex((line) => line.getBoundingClientRect().bottom > top), 0];
    }
    scan();
    current = firstFrom(...from);
    draw();
    reveal();
  }

  function step(by) {
    if (!matches.length) return;
    current = matches[(matches.indexOf(current) + by + matches.length) % matches.length];
    draw();
    reveal();
  }

  /** Call after the terminal's lines changed. Stays on the current match and never scrolls. */
  function refreshSearch() {
    if (bar.hidden || !pattern || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const was = current;
      scan();
      current = !was ? matches.at(-1) || null : matches.find((m) => m.line === was.line && m.start === was.start) || firstFrom(was.row, was.start);
      draw();
    });
  }

  function openSearch() {
    if (bar.hidden) {
      bar.hidden = false;
      searchBtn.setAttribute('aria-pressed', 'true');
      if (field.value) search(); else draw();
    }
    field.focus({ preventScroll: true });
    field.select();
  }

  function closeSearch() {
    if (bar.hidden) return;
    const focused = bar.contains(document.activeElement);
    cancelAnimationFrame(frame);
    frame = 0;
    pattern = current = null;
    matches = [];
    found = new WeakMap();
    draw();
    bar.hidden = true;
    searchBtn.setAttribute('aria-pressed', 'false');
    if (!focused) return;
    const { scrollTop } = outEl;
    focusTerminal(); // which goes to the last line, away from what was found
    outEl.scrollTop = scrollTop;
  }

  searchBtn.addEventListener('click', () => { if (bar.hidden) openSearch(); else closeSearch(); });
  closeBtn.addEventListener('click', closeSearch);
  for (const [btn, by] of [[prevBtn, -1], [nextBtn, 1]]) {
    keepFocus(btn);
    btn.addEventListener('click', () => step(by));
  }
  field.addEventListener('input', search);
  bar.addEventListener('keydown', (e) => {
    e.stopPropagation(); // Fleet's own shortcuts, such as Escape, aren't meant here
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
    else if (e.key === 'Enter' && e.target === field) { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
  });
  // Before the terminal's own handler, which would type Ctrl+F. On a Mac only ⌘F searches, so Ctrl+F still reaches the shell.
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.shiftKey || e.key.toLowerCase() !== 'f' || (apple ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)) return;
    const here = termEl.contains(document.activeElement) || root.contains(document.activeElement) || termEl.closest('.term-full');
    if (!here || !termEl.isConnected) return;
    e.preventDefault();
    e.stopPropagation();
    openSearch();
  }, { capture: true, signal });

  /* ----- Sessions ----- */
  let sessions = [];
  let sessionsKey = '';
  let menu = null;
  const isCurrent = (s) => Boolean(s.fleet || s.current);

  function closeSessions({ focus = false } = {}) {
    if (!menu) return;
    menu.remove();
    menu = null;
    sessionsBtn.setAttribute('aria-expanded', 'false');
    if (focus) sessionsBtn.focus({ preventScroll: true });
  }

  function sessionItem(s) {
    const here = isCurrent(s);
    const link = !here && REX_LINK_RE.test(s.url || '');
    const badge = make('span', 'term-sessions-badge', {}, here ? 'Here' : 'Rex');
    if (!here) badge.append(icon('external'));
    // A real link, because iOS may block a page from opening another app any other way.
    const item = make(link ? 'a' : 'button', `term-sessions-item ${here ? 'is-current' : ''}`,
      { role: 'menuitem', ...(link ? { href: s.url } : { type: 'button' }), ...(here && { 'aria-current': 'true' }) },
      make('span', 'term-sessions-dot', { 'aria-hidden': 'true' }), make('span', 'term-sessions-name', {}, s.label || 'Untitled'), badge);
    item.addEventListener('click', (e) => {
      if (onSelectSession?.(s, e) === true) e.preventDefault();
      setTimeout(() => closeSessions()); // the link has to be in the page while the browser follows it
      if (here) focusTerminal();
    });
    return item;
  }

  function placeSessions() {
    const at = sessionsBtn.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    menu.style.top = `${at.bottom + 6}px`;
    menu.style.maxHeight = `${Math.max(120, (window.visualViewport?.height ?? window.innerHeight) - at.bottom - 18)}px`;
    menu.style.left = `${Math.max(8, Math.min(at.left, width - menu.offsetWidth - 8))}px`;
  }

  function openSessions() {
    menu = make('div', 'term-sessions-menu', { role: 'menu', 'aria-label': 'Terminal sessions' }, ...sessions.map(sessionItem));
    menu.addEventListener('keydown', (e) => {
      e.stopPropagation();
      const by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (e.key === 'Escape') { e.preventDefault(); closeSessions({ focus: true }); }
      else if (e.key === 'Tab') closeSessions({ focus: true });
      else if (by) {
        e.preventDefault();
        const items = [...menu.children];
        items[(items.indexOf(document.activeElement) + by + items.length) % items.length].focus();
      }
    });
    // Outside the machine page's tile, which cuts off what doesn't fit in it.
    (root.closest('.term-full') || document.body).append(menu);
    sessionsBtn.setAttribute('aria-expanded', 'true');
    placeSessions();
  }

  /** The machine's Rex sessions, as in its fleet status: { label, url, fleet }. Hidden while there is only one. */
  function updateSessions(next) {
    const key = JSON.stringify(next || []);
    if (key === sessionsKey) return;
    sessionsKey = key;
    sessions = [...(next || [])].sort((a, b) => isCurrent(b) - isCurrent(a));
    sessionsBtn.hidden = sessions.length < 2;
    const name = sessions.find(isCurrent)?.label || 'Sessions';
    sessionsBtn.title = `${sessions.length} sessions`;
    sessionsBtn.setAttribute('aria-label', `${name}, ${sessions.length} terminal sessions`);
    sessionsBtn.replaceChildren(icon('layers'), make('span', 'term-enh-name', {}, name), make('span', 'term-enh-count', {}, String(sessions.length)));
    if (!menu) return;
    if (sessionsBtn.hidden) { closeSessions(); return; }
    const focused = [...menu.children].indexOf(document.activeElement);
    menu.replaceChildren(...sessions.map(sessionItem));
    if (focused >= 0) menu.children[Math.min(focused, sessions.length - 1)].focus({ preventScroll: true });
    placeSessions();
  }

  keepFocus(sessionsBtn);
  sessionsBtn.addEventListener('click', (e) => {
    if (menu) { closeSessions(); return; }
    openSessions();
    if (e.detail === 0) menu.firstChild.focus({ preventScroll: true }); // opened with the keyboard
  });
  document.addEventListener('pointerdown', (e) => {
    if (menu && !menu.contains(e.target) && !sessionsBtn.contains(e.target)) closeSessions();
  }, { capture: true, signal });
  document.addEventListener('scroll', (e) => { if (menu && e.target !== menu && e.target !== outEl) closeSessions(); }, { capture: true, signal });
  window.addEventListener('resize', () => closeSessions(), { signal });

  function destroy() {
    if (signal.aborted) return;
    listening.abort();
    clearTimeout(copiedTimer);
    closeSessions();
    closeSearch();
    bar.remove();
    root.remove();
  }

  mount(barEl);
  return { mount, updateMeta, updateSessions, openSearch, closeSearch, refreshSearch, destroy, get searching() { return !bar.hidden; } };
}

if (typeof window !== 'undefined') window.FleetTerminalEnhancements = { attachTerminalEnhancements };
