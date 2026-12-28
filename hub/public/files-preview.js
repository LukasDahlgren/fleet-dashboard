// The preview pages of the file browser: documents, code, tables, data, pictures, sound, film, PDF and ZIP.
//
// Files are untrusted. Their text is only ever added as text, SVG is shown as a picture and HTML in a frame that
// can't run scripts or load anything, so opening a file never runs what is in it.
import { decodeText, cellNumber, highlightLines, languageOf, linkTarget, parseMarkdown, parseTable, resolvePath, trimCut, zipDirectory, zipEntries } from './files-formats.js';
import { TONE_OF, dateText, el, icon, iconButton, pill, sizeText } from './files-parts.js';

const PART_BYTES = 512 * 1024;
const MAX_HIGHLIGHT = 200_000; // every colored word is an element, and logs have few of them
const MAX_ZIP_LIST = 8 * 1024 * 1024;
const TABLE_STEP = 500;
const TREE_STEP = 200;
const WRAP_KEY = 'fleet-files-wrap';
const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif);/i;
const PAGES = { md: 'markdown', markdown: 'markdown', csv: 'table', tsv: 'table', json: 'tree', webmanifest: 'tree', svg: 'picture', html: 'page', htm: 'page' };

const isTouch = () => matchMedia('(hover: none)').matches;
const count = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const dirOf = (path) => path.split('/').slice(0, -1).join('/');

function remembered(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function remember(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

/** Up to `limit` bytes of a file, from the start or, with `end`, the end: { bytes, from, total }. */
async function readPart(url, { signal, limit, end = false, range = end ? `-${limit}` : `0-${limit - 1}` }) {
  const res = await fetch(url, { cache: 'no-store', signal, headers: { Range: `bytes=${range}` } });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `HTTP ${res.status}`);
  const [, from, total] = /^bytes (\d+)-\d+\/(\d+)$/.exec(res.headers.get('Content-Range') || '') || [];
  // An older PC agent sends the whole file, so stop reading when there is enough.
  const reader = res.body.getReader();
  const bytes = new Uint8Array(limit);
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    const fits = value.subarray(0, limit - size);
    bytes.set(fits, size);
    size += fits.length;
  }
  void reader.cancel().catch(() => {});
  return { bytes: bytes.subarray(0, size), from: Number(from || 0), total: total === undefined ? null : Number(total) };
}

async function readAll(url, signal) {
  const res = await fetch(url, { cache: 'no-store', signal });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Fills `ctx.stage` with a file and `ctx.tools` with its buttons. Resolves when it is there.
 *
 * ctx: { entry, at: { root, path }, stage, tools, signal, urlFor(at, extra), setMeta(text), follow(path, anchor),
 *        step(by), copy(text), download(), anchor }
 */
export async function showPreview(ctx) {
  const { entry, stage, signal } = ctx;
  const kind = entry.preview;
  try {
    if (kind === 'image') return await showPicture(ctx, ctx.urlFor(ctx.at));
    if (kind === 'video' || kind === 'audio') return showMedia(ctx);
    if (kind === 'pdf') return showPdf(ctx);
    if (kind === 'text' || kind === 'text-part') return await showText(ctx);
    if (entry.ext === 'zip' && await showZip(ctx)) return;
    showCard(ctx);
  } catch (err) {
    if (signal.aborted) return;
    const text = err instanceof TypeError ? 'Hub unreachable.' : err.message;
    stage.replaceChildren(el('p', { class: 'ff-notice', text }));
  }
}

const setStage = (stage, kind, ...children) => {
  stage.className = `ff-stage is-${kind}`;
  stage.replaceChildren(...children.filter(Boolean));
};

/** Buttons of which one is on: options are [id, label]. */
function choice(options, active, label, onPick) {
  const group = el('div', { class: 'ff-choice', role: 'group', 'aria-label': label });
  const draw = (current) => group.replaceChildren(...options.map(([id, text]) => el('button', {
    type: 'button', class: 'ff-chip', text, 'aria-pressed': String(id === current), on: { click: () => { if (id !== current) { draw(id); onPick(id); } } },
  })));
  draw(active);
  return group;
}

function toggle(name, label, on, onChange) {
  const button = iconButton(name, label, () => { set(!on); onChange(on); });
  const set = (next) => { on = next; button.setAttribute('aria-pressed', String(on)); };
  set(on);
  return button;
}

/* ---------- Text ---------- */

async function showText(ctx) {
  const { entry, stage, signal, tools } = ctx;
  const page = PAGES[entry.ext];
  let mode = page ? 'page' : 'source';
  let end = entry.ext === 'log';
  let text = '';
  let parsed = null;

  async function load() {
    if (entry.preview !== 'text-part') {
      text = decodeText(await readAll(ctx.urlFor(ctx.at), signal));
      return;
    }
    const part = await readPart(ctx.urlFor(ctx.at), { signal, limit: PART_BYTES, end });
    const total = part.total ?? entry.size;
    end = part.from > 0;
    text = trimCut(decodeText(part.bytes), { start: end, end: !end && part.bytes.length < total });
    ctx.setMeta(`${end ? 'Last' : 'First'} ${sizeText(part.bytes.length)}`);
  }

  /** The page for this text, or null when it can only be shown as source. */
  function build() {
    if (page === 'markdown') return end ? null : () => showMarkdown(ctx, text);
    if (page === 'table') {
      const rows = end ? [] : parseTable(text);
      return rows.length ? () => showTable(ctx, rows) : null;
    }
    if (entry.preview === 'text-part') return null;
    if (page === 'tree') {
      try {
        const value = parseJson(text);
        return typeof value === 'object' && value !== null && !(value instanceof Exact) ? () => showTree(ctx, value) : null;
      } catch { return null; }
    }
    if (page === 'picture') return () => showPicture(ctx, svgUrl(text, signal));
    if (page === 'page') return () => showHtml(ctx, text);
    return null;
  }

  async function draw() {
    const more = [];
    if (parsed) more.push(choice([['page', 'Preview'], ['source', 'Source']], mode, 'Show as', (id) => { mode = id; stage.scrollTop = 0; void draw(); }));
    if (entry.preview === 'text-part') {
      more.push(choice([['start', 'Start'], ['end', 'End']], end ? 'end' : 'start', 'Part of the file', (id) => { end = id === 'end'; void reload(); }));
    }
    const copyBtn = iconButton('copy', 'Copy all', () => ctx.copy(text));
    tools.replaceChildren(...more, el('span', { class: 'ff-gap' }), copyBtn);
    if (!text.trim()) return stage.replaceChildren(el('p', { class: 'ff-notice', text: 'This file is empty.' }));
    if (parsed && mode === 'page') await parsed();
    else showSource(ctx, text, languageOf(entry.name), !end);
  }

  async function reload() {
    stage.replaceChildren(el('span', { class: 'ff-spin' }));
    try {
      await load();
    } catch (err) {
      if (!signal.aborted) stage.replaceChildren(el('p', { class: 'ff-notice', text: err instanceof TypeError ? 'Hub unreachable.' : err.message }));
      return;
    }
    if (signal.aborted) return;
    parsed = build();
    await draw();
    if (end && !(parsed && mode === 'page')) stage.scrollTop = stage.scrollHeight;
  }
  await reload();
}

const paint = (tokens) => tokens.map(([cls, part]) => (cls ? el('span', { class: `ff-t-${cls}`, text: part }) : part));

function showSource({ stage, tools, setMeta, entry }, text, lang, numbered) {
  const lines = highlightLines(text.replace(/\n$/, ''), text.length <= MAX_HIGHLIGHT || lang === 'log' ? lang : '');
  const saved = remembered(WRAP_KEY);
  let wrap = saved ? saved === '1' : isTouch() || ['', 'md', 'log'].includes(lang);
  const code = el('div', { class: 'ff-code' }, ...lines.map((tokens, i) => el('div', { class: 'ff-line', 'data-n': i + 1 }, ...paint(tokens), !tokens.length && '\n')));
  code.style.setProperty('--digits', String(lines.length).length);
  code.classList.toggle('is-wrapped', wrap);
  code.classList.toggle('is-numbered', numbered); // which line the end of a file starts on isn't known
  setStage(stage, 'source', code);
  tools.lastElementChild.before(toggle('wrap', 'Wrap long lines', wrap, (on) => {
    wrap = on;
    remember(WRAP_KEY, on ? '1' : '0');
    code.classList.toggle('is-wrapped', on);
  }));
  if (entry.preview !== 'text-part') setMeta(count(lines.length, 'line'));
}

/* ---------- Markdown ---------- */

function showMarkdown(ctx, text) {
  const { stage, tools, signal } = ctx;
  const doc = parseMarkdown(text);
  const dir = dirOf(ctx.at.path);
  const places = new Map(); // heading and footnote ids -> elements
  const remote = [];        // functions that load a picture from another site

  const inline = (nodes) => nodes.map((node) => {
    if (typeof node === 'string') return node;
    if (node.type === 'break') return el('br');
    if (node.type === 'code') return el('code', { text: node.text });
    if (node.type === 'image') return image(node);
    if (node.type === 'link') return link(node.href, inline(node.children));
    if (node.type === 'note') return el('sup', {}, link(`#note-${node.label}`, [String(node.number)]));
    return el(node.type, {}, ...inline(node.children));
  });

  function link(href, children) {
    const target = linkTarget(href);
    if (target?.web) return el('a', { href: target.web, target: '_blank', rel: 'noopener noreferrer' }, ...children);
    if (!target) return el('span', {}, ...children);
    return el('a', { href: '#', on: { click: (e) => {
      e.preventDefault();
      if (target.file === undefined) goTo(target.anchor);
      else ctx.follow(resolvePath(dir, target.file), target.anchor);
    } } }, ...children);
  }

  function image({ src, alt, width }) {
    const picture = el('img', { alt, loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' });
    if (/^\d{1,4}$/.test(width)) picture.width = Number(width);
    const missing = () => picture.replaceWith(el('span', { class: 'ff-missing', text: alt || 'Picture' }));
    picture.addEventListener('error', missing);
    if (DATA_IMAGE_RE.test(src)) { picture.src = src; return picture; }
    const target = linkTarget(src);
    if (target?.web?.startsWith('http')) {
      // Loading it would tell that site that the file was opened, so it takes a tap.
      const holder = el('button', { type: 'button', class: 'ff-missing', text: alt || 'Picture', title: target.web, on: { click: (e) => { e.preventDefault(); e.stopPropagation(); showRemote(); } } });
      remote.push(() => { picture.src = target.web; holder.replaceWith(picture); });
      return holder;
    }
    const path = target?.file ? resolvePath(dir, target.file) : null;
    if (path === null) return el('span', { class: 'ff-missing', text: alt || 'Picture' });
    const url = ctx.urlFor({ root: ctx.at.root, path });
    if (!/\.svg$/i.test(path)) picture.src = url;
    else readPart(url, { signal, limit: PART_BYTES }).then(({ bytes }) => { picture.src = svgUrl(decodeText(bytes), signal); }).catch(missing);
    return picture;
  }

  const list = (block) => el(block.ordered ? 'ol' : 'ul', { class: block.loose && 'is-loose', start: block.ordered && block.start !== 1 ? block.start : null },
    ...block.items.map((item) => el('li', { class: item.checked !== null && 'ff-task' },
      item.checked !== null && el('span', { class: `ff-check${item.checked ? ' is-done' : ''}`, role: 'img', 'aria-label': item.checked ? 'Done' : 'Not done' }),
      ...draw(item.blocks))));

  const cell = (tag, nodes, align) => {
    const node = el(tag, {}, ...inline(nodes));
    if (align) node.style.textAlign = align;
    return node;
  };

  const draw = (blocks) => blocks.map((block) => {
    switch (block.type) {
      case 'heading': {
        const node = el(`h${block.level}`, {}, ...inline(block.inline));
        places.set(block.id, node);
        return node;
      }
      case 'paragraph': return el('p', {}, ...inline(block.inline));
      case 'code': return codeBlock(ctx, block);
      case 'rule': return el('hr');
      case 'list': return list(block);
      case 'details': {
        const node = el('details', {}, el('summary', {}, ...inline(block.summary)), ...draw(block.blocks));
        node.open = block.open;
        return node;
      }
      case 'quote': return el('blockquote', { class: block.callout && `ff-callout is-${block.callout}` },
        block.callout && el('p', { class: 'ff-callout-title' }, ...(block.title ? inline(block.title) : [block.callout[0].toUpperCase() + block.callout.slice(1)])),
        ...draw(block.blocks));
      case 'table': return el('div', { class: 'ff-scroll' }, el('table', {},
        el('thead', {}, el('tr', {}, ...block.head.map((nodes, i) => cell('th', nodes, block.align[i])))),
        el('tbody', {}, ...block.rows.map((row) => el('tr', {}, ...row.map((nodes, i) => cell('td', nodes, block.align[i])))))));
      default: return null;
    }
  });

  function goTo(anchor) {
    const node = places.get(anchor) || places.get(anchor.toLowerCase());
    if (!anchor) stage.scrollTop = 0;
    if (!node) return;
    for (let up = node.parentElement; up && up !== stage; up = up.parentElement) if (up.tagName === 'DETAILS') up.open = true;
    node.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  const article = el('article', { class: 'ff-md' },
    doc.meta?.length && el('dl', { class: 'ff-facts' }, ...doc.meta.flatMap(([key, value]) => [el('dt', { text: key }), el('dd', { text: value })])),
    ...draw(doc.blocks),
    doc.notes.length && el('ol', { class: 'ff-notes' }, ...doc.notes.map((note) => {
      const node = el('li', {}, ...draw(note.blocks));
      places.set(`note-${note.label}`, node);
      return node;
    })));
  const headings = doc.headings.filter((heading) => heading.level <= 3 && heading.text);
  const top = Math.min(...headings.map((heading) => heading.level));
  const outline = headings.length > 2 && el('nav', { class: 'ff-outline', 'aria-label': 'Contents' }, ...headings.map((heading) => el('button', {
    type: 'button', class: `ff-outline-item is-${heading.level - top}`, text: heading.text, on: { click: () => goTo(heading.id) },
  })));
  const wide = stage.clientWidth >= 820;
  setStage(stage, 'markdown', outline, article);
  stage.classList.toggle('has-outline', Boolean(outline) && wide);

  const last = tools.lastElementChild;
  let remoteBtn = null;
  function showRemote() {
    for (const load of remote.splice(0)) load();
    remoteBtn?.remove();
  }
  if (remote.length) {
    remoteBtn = el('button', { type: 'button', class: 'ff-pill', text: 'Web images', title: 'They come from other sites, which can then see that you opened this', on: { click: showRemote } });
    last.before(remoteBtn);
  }
  if (outline) last.before(toggle('outline', 'Contents', wide, (on) => { stage.classList.toggle('has-outline', on); if (!wide) stage.scrollTop = 0; }));
  ctx.setMeta('');
  if (ctx.anchor) {
    places.get(ctx.anchor)?.scrollIntoView({ block: 'start' });
    ctx.anchor = '';
  }
}

function codeBlock({ copy }, { lang, text }) {
  const known = text.length <= MAX_HIGHLIGHT ? languageOf(lang) : '';
  const lines = highlightLines(text, known);
  return el('div', { class: 'ff-block' },
    el('pre', {}, ...lines.flatMap((tokens, i) => [i ? '\n' : '', ...paint(tokens)])),
    iconButton('copy', 'Copy', () => copy(text)));
}

/* ---------- CSV ---------- */

function showTable({ stage, setMeta }, [head, ...rows]) {
  const width = rows.reduce((most, row) => Math.max(most, row.length), head.length);
  const columns = Array.from({ length: width }, (_, i) => i);
  const numeric = columns.map((i) => {
    const filled = rows.slice(0, 200).map((row) => row[i]).filter((value) => value?.trim());
    return filled.length > 0 && filled.every((value) => !Number.isNaN(cellNumber(value)));
  });
  const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
  let order = rows.map((row, i) => [row, i + 1]);
  let sorted = null; // { column, down }
  let shown = 0;

  const body = el('tbody');
  const more = el('button', { type: 'button', class: 'ff-pill ff-show-more', on: { click: () => grow() } });
  function grow() {
    const next = order.slice(shown, shown + TABLE_STEP);
    body.append(...next.map(([row, number]) => el('tr', {}, el('th', { scope: 'row', text: number }),
      ...columns.map((i) => el('td', { class: numeric[i] && 'is-number', text: row[i] ?? '', title: (row[i] ?? '').length > 60 ? row[i] : null })))));
    shown += next.length;
    more.hidden = shown >= order.length;
    more.textContent = `Show ${Math.min(TABLE_STEP, order.length - shown).toLocaleString()} more`;
  }

  const heads = columns.map((i) => {
    const button = el('button', { type: 'button', text: head[i] || `Column ${i + 1}`, on: { click: () => sortBy(i) } });
    return el('th', { scope: 'col', class: numeric[i] && 'is-number', 'aria-sort': 'none' }, button);
  });
  function sortBy(column) {
    // Up, then down, then back to the order in the file.
    sorted = sorted?.column !== column ? { column, down: false } : sorted.down ? null : { column, down: true };
    heads.forEach((th, i) => th.setAttribute('aria-sort', sorted?.column === i ? (sorted.down ? 'descending' : 'ascending') : 'none'));
    order = rows.map((row, i) => [row, i + 1]);
    if (sorted) {
      const value = (row) => (row[column] ?? '').trim();
      const by = numeric[column] ? (a, b) => cellNumber(a) - cellNumber(b) : compare;
      // Empty cells stay last either way.
      order.sort(([a], [b]) => (!value(a) || !value(b) ? Number(!value(a)) - Number(!value(b)) : by(value(a), value(b)) * (sorted.down ? -1 : 1)));
    }
    body.replaceChildren();
    shown = 0;
    grow();
  }
  grow();
  setStage(stage, 'table', el('table', { class: 'ff-table' }, el('thead', {}, el('tr', {}, el('th', { class: 'ff-corner', 'aria-label': 'Row' }), ...heads)), body), more);
  setMeta(`${count(rows.length, 'row')} · ${count(width, 'column')}`);
}

/* ---------- JSON ---------- */

/** A number that JavaScript would round, kept as it was written. */
class Exact { constructor(text) { this.text = text; } }

function parseJson(text) {
  return JSON.parse(text.replace(/^\uFEFF/, ''), (_key, value, context) => (
    typeof value === 'number' && context?.source && /^-?\d{16,}$/.test(context.source) && String(value) !== context.source ? new Exact(context.source) : value));
}

function showTree({ stage, setMeta }, root) {
  const isBranch = (value) => typeof value === 'object' && value !== null && !(value instanceof Exact) && Object.keys(value).length > 0;
  const leaf = (value) => {
    if (value instanceof Exact) return el('span', { class: 'ff-t-num', text: value.text });
    const cls = typeof value === 'string' ? 'str' : typeof value === 'number' ? 'num' : 'key';
    return el('span', { class: `ff-t-${cls}`, text: JSON.stringify(value) });
  };
  const sizeOf = (value) => (Array.isArray(value) ? count(value.length, 'item') : count(Object.keys(value).length, 'key'));

  function children(value) {
    const box = el('div', { class: 'ff-tree-children' });
    const entries = Object.entries(value);
    let shown = 0;
    const more = el('button', { type: 'button', class: 'ff-pill ff-show-more', on: { click: () => grow() } });
    function grow() {
      more.remove();
      box.append(...entries.slice(shown, shown + TREE_STEP).map(([key, child]) => row(key, child, Array.isArray(value))));
      shown = Math.min(entries.length, shown + TREE_STEP);
      if (shown < entries.length) { more.textContent = `Show more (${(entries.length - shown).toLocaleString()} left)`; box.append(more); }
    }
    grow();
    return box;
  }
  function row(key, value, inArray, open = false) {
    const name = key === null ? null : el('span', { class: inArray ? 'ff-tree-index' : 'ff-t-prop', text: key });
    if (!isBranch(value)) return el('div', { class: 'ff-tree-leaf' }, name, leaf(value));
    const node = el('details', { class: 'ff-tree-branch' }, el('summary', {}, name, el('span', { class: 'ff-tree-size', text: `${Array.isArray(value) ? '[ ]' : '{ }'} ${sizeOf(value)}` })));
    // Filled when it is first opened, so a big file opens as fast as a small one.
    const fill = () => { if (node.open && node.childElementCount === 1) node.append(children(value)); };
    node.addEventListener('toggle', fill);
    if (open) { node.open = true; fill(); }
    return node;
  }
  const top = row(null, root, false, true);
  const inside = [...top.querySelectorAll(':scope > .ff-tree-children > details')];
  if (inside.length <= 12) for (const node of inside) node.open = true;
  setStage(stage, 'tree', el('div', { class: 'ff-tree' }, top));
  setMeta(sizeOf(root));
}

/* ---------- HTML and pictures ---------- */

/** An SVG as the address of a picture. Shown that way, its scripts never run and it can't load anything. */
function svgUrl(text, signal) {
  const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
  signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
  return url;
}

function showHtml({ stage, setMeta }, text) {
  const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:";
  const frame = el('iframe', { class: 'ff-frame', title: 'Page', referrerPolicy: 'no-referrer' });
  frame.setAttribute('sandbox', '');
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${text}`;
  setStage(stage, 'page', frame);
  setMeta('Without scripts and web content');
}

function showPicture({ stage, tools, setMeta, entry, step, signal }, src) {
  const image = el('img', { alt: entry.name });
  image.draggable = false;
  return new Promise((resolve) => {
    image.addEventListener('error', () => {
      if (!signal.aborted) stage.replaceChildren(el('p', { class: 'ff-notice', text: /^hei[cf]$/.test(entry.ext) ? 'Only Safari can show HEIC photos. Try downloading it.' : "This image can't be shown. Try downloading it." }));
      resolve();
    });
    image.addEventListener('load', () => {
      if (signal.aborted) return resolve();
      setStage(stage, 'image', image);
      if (image.naturalWidth) setMeta(`${image.naturalWidth} × ${image.naturalHeight}`);
      const zoom = makeZoom(stage, image, { step, signal });
      if (!tools.childElementCount) tools.append(el('span', { class: 'ff-gap' }));
      const buttons = [iconButton('zoom', 'Zoom', () => zoom.toggle())];
      if (/^(?:png|svg|webp|gif|ico|avif)$/.test(entry.ext)) buttons.unshift(toggle('light', 'Light background', false, (on) => stage.classList.toggle('is-light', on)));
      tools.querySelector('.ff-gap').after(...buttons);
      resolve();
    });
    image.src = src;
  });
}

/** Pinch, wheel, double tap and drag on a picture, and a swipe to the next one while it isn't zoomed in. */
function makeZoom(stage, image, { step, signal }) {
  const pointers = new Map();
  let scale = 1;
  let x = 0;
  let y = 0;
  let start = null;
  let lastTap = 0;
  const inner = new AbortController(); // gone when the picture is, also when only the source is shown instead
  const options = { signal: AbortSignal.any([signal, inner.signal]), passive: false };
  const listen = (type, fn) => stage.addEventListener(type, (e) => (image.isConnected ? fn(e) : inner.abort()), options);

  function apply() {
    scale = Math.min(12, Math.max(1, scale));
    const roomX = Math.max(0, (image.clientWidth * scale - stage.clientWidth) / 2);
    const roomY = Math.max(0, (image.clientHeight * scale - stage.clientHeight) / 2);
    x = Math.min(roomX, Math.max(-roomX, x));
    y = Math.min(roomY, Math.max(-roomY, y));
    image.style.transform = scale === 1 ? '' : `translate(${x}px, ${y}px) scale(${scale})`;
    stage.classList.toggle('is-zoomed', scale > 1);
  }
  /** Zooms so that what is under (clientX, clientY) stays there. */
  function zoomTo(next, clientX, clientY) {
    const box = stage.getBoundingClientRect();
    const fromX = clientX - box.left - box.width / 2;
    const fromY = clientY - box.top - box.height / 2;
    const ratio = Math.min(12, Math.max(1, next)) / scale;
    x = fromX - (fromX - x) * ratio;
    y = fromY - (fromY - y) * ratio;
    scale *= ratio;
    apply();
  }
  function toggleZoom(clientX, clientY) {
    const box = stage.getBoundingClientRect();
    const actual = image.naturalWidth / (image.clientWidth || 1);
    zoomTo(scale > 1 ? 1 : Math.max(2, actual), clientX ?? box.left + box.width / 2, clientY ?? box.top + box.height / 2);
  }
  const spread = () => {
    const [a, b] = [...pointers.values()];
    return { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };

  listen('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) zoomTo(scale * Math.exp(-e.deltaY / 120), e.clientX, e.clientY);
    else if (scale > 1) { x -= e.deltaX; y -= e.deltaY; apply(); } else return;
    e.preventDefault();
  });
  // Safari and Fleet.app report a pinch on the trackpad this way.
  let pinched = 1;
  listen('gesturestart', (e) => { e.preventDefault(); pinched = scale; });
  listen('gesturechange', (e) => { e.preventDefault(); if (!pointers.size) zoomTo(pinched * e.scale, e.clientX, e.clientY); });
  listen('pointerdown', (e) => {
    if (e.button) return;
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    start = pointers.size === 1 ? { x: e.clientX, y: e.clientY, at: e.timeStamp } : null;
  });
  listen('pointermove', (e) => {
    const point = pointers.get(e.pointerId);
    if (!point) return;
    const before = pointers.size === 2 ? spread() : null;
    const dx = e.clientX - point.x;
    const dy = e.clientY - point.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (before) {
      const now = spread();
      x += now.x - before.x;
      y += now.y - before.y;
      zoomTo(scale * (now.distance / before.distance), now.x, now.y);
    } else if (pointers.size === 1 && scale > 1) { x += dx; y += dy; apply(); }
  });
  const release = (e) => {
    if (!pointers.delete(e.pointerId) || !start || e.type === 'pointercancel') return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.hypot(dx, dy) < 10) {
      if (e.timeStamp - lastTap < 320) { lastTap = 0; toggleZoom(e.clientX, e.clientY); } else lastTap = e.timeStamp;
    } else if (scale === 1 && e.pointerType !== 'mouse' && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
    start = null;
  };
  listen('pointerup', release);
  listen('pointercancel', release);
  return { toggle: () => toggleZoom() };
}

/* ---------- Sound, film and PDF ---------- */

const badge = (entry) => el('span', { class: `ff-badge is-${TONE_OF.get(entry.ext) || 'plain'} is-big`, text: (entry.ext || 'file').slice(0, 4) });
const timeText = (seconds) => {
  const whole = Math.round(seconds);
  const parts = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
  return parts.slice(parts[0] ? 0 : 1).map((n, i) => (i ? String(n).padStart(2, '0') : n)).join(':');
};

function showMedia(ctx) {
  const { stage, entry, signal, setMeta } = ctx;
  const isVideo = entry.preview === 'video';
  const player = el(entry.preview, { controls: true, preload: 'metadata', src: ctx.urlFor(ctx.at), 'aria-label': entry.name });
  player.setAttribute('playsinline', '');
  player.addEventListener('loadedmetadata', () => {
    const facts = [Number.isFinite(player.duration) && timeText(player.duration), isVideo && player.videoWidth && `${player.videoWidth} × ${player.videoHeight}`];
    setMeta(facts.filter(Boolean).join(' · '));
  });
  player.addEventListener('error', () => { if (!signal.aborted) showCard(ctx, "This browser can't play this file."); });
  // Without this it goes on loading, and sounding, after it is gone.
  signal.addEventListener('abort', () => { player.pause(); player.removeAttribute('src'); player.load(); }, { once: true });
  setStage(stage, entry.preview, !isVideo && badge(entry), player);
}

function showPdf(ctx) {
  const url = ctx.urlFor(ctx.at);
  // Phones show only the first page of a PDF inside another page, or nothing at all.
  if (isTouch() || navigator.pdfViewerEnabled === false) {
    return showCard(ctx, '', el('a', { class: 'ff-pill is-main', href: url, target: '_blank', rel: 'noopener', svg: icon('open') }, el('span', { text: 'Open PDF' })));
  }
  setStage(ctx.stage, 'pdf', el('iframe', { class: 'ff-frame', title: ctx.entry.name, src: url }));
}

/* ---------- ZIP and everything else ---------- */

/** Reads only the list at the end of the file. Resolves to false when it can't be read. */
async function showZip({ entry, at, urlFor, stage, signal, setMeta }) {
  if (entry.size < 22) return false;
  let files;
  try {
    const url = urlFor(at);
    const tail = await readPart(url, { signal, limit: Math.min(entry.size, 66_000), end: true });
    if (tail.total === null) return false; // an older PC agent, which only sends whole files
    const found = zipDirectory(tail.bytes);
    if (!found || found.size > MAX_ZIP_LIST) return false;
    const bytes = found.offset >= tail.from ? tail.bytes.subarray(found.offset - tail.from)
      : found.size ? (await readPart(url, { signal, limit: found.size, range: `${found.offset}-${found.offset + found.size - 1}` })).bytes : new Uint8Array();
    files = zipEntries(bytes).filter((file) => !file.dir);
  } catch (err) {
    if (signal.aborted) throw err;
    return false;
  }
  if (!files.length) return false;
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const list = el('ul', { class: 'ff-zip' });
  let shown = 0;
  const more = el('button', { type: 'button', class: 'ff-pill ff-show-more', on: { click: () => grow() } });
  function grow() {
    list.append(...files.slice(shown, shown + TABLE_STEP).map((file) => {
      const dir = dirOf(file.name);
      return el('li', {}, el('span', { class: 'ff-zip-name' }, dir && el('span', { class: 'ff-zip-dir', text: `${dir}/` }), file.name.slice(dir ? dir.length + 1 : 0)), el('span', { class: 'ff-meta', text: sizeText(file.size) }));
    }));
    shown += TABLE_STEP;
    more.hidden = shown >= files.length;
    more.textContent = `Show more (${(files.length - shown).toLocaleString()} left)`;
  }
  grow();
  setStage(stage, 'zip', list, more);
  setMeta(`${count(files.length, 'file')}, ${sizeText(files.reduce((sum, file) => sum + file.size, 0))} unpacked`);
  return true;
}

/** For files without a page of their own: what it is, and what can be done with it. */
function showCard(ctx, note = '', main = null) {
  const { entry, stage, download } = ctx;
  const mayBeText = !entry.preview && entry.size > 0 && !['image', 'media', 'doc', 'archive'].includes(TONE_OF.get(entry.ext));
  const asText = mayBeText && pill('text', 'View as text', async () => {
    await showPreview({ ...ctx, entry: { ...entry, preview: entry.size > PART_BYTES ? 'text-part' : 'text' } });
  });
  setStage(stage, 'card', el('div', { class: 'ff-card' },
    badge(entry),
    el('p', { class: 'ff-card-name', text: entry.name }),
    el('p', { class: 'ff-meta', text: `${sizeText(entry.size)} · ${dateText(entry.mtimeMs)}` }),
    note && el('p', { class: 'ff-card-note', text: note }),
    el('div', { class: 'ff-card-actions' }, main, pill('download', 'Download', download, main ? '' : 'is-main'), asText)));
}
