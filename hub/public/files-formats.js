// Reads the formats the file browser shows: Markdown, source code, CSV and ZIP.
//
// Nothing here touches the page. Everything comes back as plain data, and files-preview.js builds elements from it
// one by one, so nothing written in a file can turn into markup.

/* ---------- Text ---------- */

/** Bytes as text. Notepad and PowerShell like UTF-16, which starts with a mark of its own. */
export function decodeText(bytes) {
  const [a, b] = bytes;
  const encoding = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding).decode(bytes).replace(/\r\n?/g, '\n');
}

/** Drops the lines a cut went through, at either end. */
export function trimCut(text, { start = false, end = false } = {}) {
  let from = 0;
  let to = text.length;
  if (start) from = text.indexOf('\n') + 1;
  if (end && text.lastIndexOf('\n') > from) to = text.lastIndexOf('\n');
  return text.slice(from, to).replace(/^\uFFFD+|\uFFFD+$/g, '');
}

/* ---------- Links ---------- */

/**
 * Where a link in a document goes: { web }, { anchor }, { file, anchor } or null.
 * Anything with a scheme other than http, https and mailto is null, so it can't be followed.
 */
export function linkTarget(href) {
  const clean = String(href ?? '').replace(/[\x00-\x20\x7f]+/g, (space) => (/^ +$/.test(space) ? ' ' : '')).trim();
  if (!clean) return null;
  if (clean.startsWith('//')) return { web: `https:${clean}` };
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return /^(?:https?|mailto):/i.test(clean) ? { web: clean } : null;
  const [, file, anchor] = /^([^#]*)(?:#(.*))?$/.exec(clean);
  if (!file) return anchor === undefined ? null : { anchor: unescapeUrl(anchor) };
  return { file: unescapeUrl(file.split('?')[0]), anchor: anchor ? unescapeUrl(anchor) : '' };
}

function unescapeUrl(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

/** `rel` as seen from the folder `dir`, or null when it leads out of the shared folder. */
export function resolvePath(dir, rel) {
  const parts = rel.startsWith('/') || !dir ? [] : dir.split('/');
  for (const part of rel.split('/')) {
    if (!part || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join('/');
}

/* ---------- Markdown: blocks ---------- */

const MAX_DEPTH = 24;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*([^`]*)$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const ITEM_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const DEFINITION_RE = /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+["'(].*["')])?[ \t]*$/;
const FOOTNOTE_RE = /^ {0,3}\[\^([^\]\s]+)\]:[ \t]*(.*)$/;
const CALLOUT_RE = /^\[!(note|tip|important|warning|caution)\][+-]?[ \t]*(.*)$/i;
const isBlank = (line) => !line.trim();
const labelKey = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();

/** How far a line is indented, with tabs counted as four columns. */
function indentOf(line) {
  let columns = 0;
  for (const char of line) {
    if (char === ' ') columns += 1;
    else if (char === '\t') columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}

function dedent(line, columns) {
  let at = 0;
  let done = 0;
  while (done < columns && (line[at] === ' ' || line[at] === '\t')) {
    done += line[at] === '\t' ? 4 - (done % 4) : 1;
    at += 1;
  }
  return ' '.repeat(Math.max(0, done - columns)) + line.slice(at);
}

/**
 * { meta, blocks, headings, notes }: the front matter as [key, value] pairs, the document, its headings in order
 * as { level, id, text }, and its footnotes as { label, blocks }.
 */
export function parseMarkdown(text) {
  const lines = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const meta = takeFrontMatter(lines);
  const ctx = { links: new Map(), noteText: new Map(), noteOrder: [], headings: [], slugs: new Map() };
  const blocks = parseBlocks(takeDefinitions(lines, ctx), ctx, 0);
  const notes = [];
  // A footnote can point to another one, which then joins the end of this list.
  for (let i = 0; i < ctx.noteOrder.length; i += 1) {
    const label = ctx.noteOrder[i];
    notes.push({ label, blocks: parseBlocks(ctx.noteText.get(label), ctx, 1) });
  }
  return { meta, blocks, headings: ctx.headings, notes };
}

function takeFrontMatter(lines) {
  if (lines[0]?.trimEnd() !== '---') return null;
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 2 || !/^[\w"'-][^:]*:(?:\s|$)/.test(lines[1])) return null;
  const pairs = [];
  for (const line of lines.splice(0, end + 1).slice(1, -1)) {
    const match = /^([\w"'-][^:]*):(?:\s+(.*))?$/.exec(line);
    if (match) pairs.push([match[1].replace(/^["']|["']$/g, ''), (match[2] || '').trim().replace(/^(["'])(.*)\1$/, '$2')]);
    else if (pairs.length && !isBlank(line)) {
      const last = pairs[pairs.length - 1];
      const more = line.trim();
      last[1] += last[1] ? `${more.startsWith('- ') ? ', ' : ' '}${more.replace(/^- /, '')}` : more.replace(/^- /, '');
    }
  }
  return pairs;
}

/** Link targets and footnotes can stand below the place that uses them, so they are collected first. */
function takeDefinitions(lines, ctx) {
  const rest = [];
  let fence = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const mark = FENCE_RE.exec(line);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = '';
    } else if (mark) fence = mark[1];
    else {
      const note = FOOTNOTE_RE.exec(line);
      if (note) {
        const body = [note[2]];
        while (i + 1 < lines.length && (indentOf(lines[i + 1]) >= 2 || (isBlank(lines[i + 1]) && indentOf(lines[i + 2] || '') >= 2))) {
          i += 1;
          body.push(dedent(lines[i], 4));
        }
        if (!ctx.noteText.has(labelKey(note[1]))) ctx.noteText.set(labelKey(note[1]), body);
        continue;
      }
      const link = DEFINITION_RE.exec(line);
      if (link) {
        if (!ctx.links.has(labelKey(link[1]))) ctx.links.set(labelKey(link[1]), link[2]);
        continue;
      }
    }
    rest.push(line);
  }
  return rest;
}

/** Whether `line` ends a paragraph above it without a blank line between them. */
function startsBlock(line, next) {
  if (/^ {0,3}(?:>|<!--|<\/?details\b)/i.test(line) || HR_RE.test(line) || HEADING_RE.test(line) || FENCE_RE.test(line)) return true;
  const item = ITEM_RE.exec(line);
  if (item && indentOf(line) < 4 && item[4] && (!/\d/.test(item[2]) || parseInt(item[2], 10) === 1)) return true;
  return isTableStart(line, next);
}

function splitRow(line) {
  const cells = [''];
  const text = line.trim().replace(/^\|/, '');
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === '|') { cells[cells.length - 1] += '|'; i += 1; }
    else if (text[i] === '|') cells.push('');
    else cells[cells.length - 1] += text[i];
  }
  if (cells.length > 1 && isBlank(cells[cells.length - 1])) cells.pop();
  return cells.map((cell) => cell.trim());
}

function isTableStart(line, next) {
  if (!line.includes('|') || !next || !/^[ \t|:-]+$/.test(next) || !next.includes('-')) return false;
  const marks = splitRow(next);
  return marks.every((cell) => /^:?-+:?$/.test(cell)) && marks.length === splitRow(line).length;
}

function parseBlocks(lines, ctx, depth) {
  const blocks = [];
  if (depth > MAX_DEPTH) return [{ type: 'paragraph', inline: [lines.join('\n')] }];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i += 1; continue; }
    const indent = indentOf(line);

    if (indent >= 4) {
      const code = [];
      while (i < lines.length && (isBlank(lines[i]) || indentOf(lines[i]) >= 4)) code.push(dedent(lines[i++], 4));
      blocks.push({ type: 'code', lang: '', text: code.join('\n').trimEnd() });
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const code = [];
      for (i += 1; i < lines.length; i += 1) {
        const end = FENCE_RE.exec(lines[i]);
        if (end && end[1].startsWith(fence[1]) && !end[2].trim()) break;
        code.push(dedent(lines[i], indent));
      }
      i += 1;
      blocks.push({ type: 'code', lang: fence[2].trim().split(/[\s{,]/)[0].toLowerCase(), text: code.join('\n') });
      continue;
    }

    if (/^ {0,3}<!--/.test(line)) {
      while (i < lines.length && !lines[i].includes('-->')) i += 1;
      if (i < lines.length) lines[i] = lines[i].slice(lines[i].indexOf('-->') + 3);
      continue;
    }
    const hidden = /^ {0,3}<(script|style|template)\b/i.exec(line);
    if (hidden) {
      const end = `</${hidden[1].toLowerCase()}>`;
      while (i < lines.length && !lines[i].toLowerCase().includes(end)) i += 1;
      i += 1;
      continue;
    }
    if (/^ {0,3}<details\b/i.test(line)) {
      const start = i;
      let open = 0;
      for (; i < lines.length; i += 1) {
        open += (lines[i].match(/<details\b/gi) || []).length - (lines[i].match(/<\/details>/gi) || []).length;
        if (open <= 0) break;
      }
      i += 1;
      const inner = lines.slice(start, i).join('\n').replace(/^\s*<details[^>]*>/i, '').replace(/<\/details>\s*$/i, '');
      const summary = /<summary[^>]*>([^]*?)<\/summary>/i.exec(inner);
      blocks.push({
        type: 'details',
        open: /<details[^>]*\sopen\b/i.test(line),
        summary: parseInline(summary ? summary[1].trim() : 'Details', ctx),
        blocks: parseBlocks((summary ? inner.replace(summary[0], '') : inner).split('\n'), ctx, depth + 1),
      });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const words = (heading[2] || '').trim().split(' ');
      if (/^#+$/.test(words[words.length - 1])) words.pop();
      blocks.push(makeHeading(heading[1].length, words.join(' ').trim(), ctx));
      i += 1;
      continue;
    }
    if (HR_RE.test(line)) { blocks.push({ type: 'rule' }); i += 1; continue; }

    if (/^ {0,3}>/.test(line)) {
      const inner = [];
      while (i < lines.length && !isBlank(lines[i]) && (/^ {0,3}>/.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) {
        inner.push(lines[i++].replace(/^ {0,3}> ?/, ''));
      }
      const callout = CALLOUT_RE.exec(inner[0].trim());
      if (callout) inner.shift();
      blocks.push({
        type: 'quote',
        callout: callout ? callout[1].toLowerCase() : null,
        title: callout?.[2] ? parseInline(callout[2], ctx) : null,
        blocks: parseBlocks(inner, ctx, depth + 1),
      });
      continue;
    }

    if (ITEM_RE.test(line)) {
      const found = takeList(lines, i, ctx, depth);
      blocks.push(found.list);
      i = found.next;
      continue;
    }

    if (isTableStart(line, lines[i + 1])) {
      const cells = (text) => splitRow(text).map((cell) => parseInline(cell, ctx));
      const align = splitRow(lines[i + 1]).map((mark) => (/^:-+:$/.test(mark) ? 'center' : mark.endsWith(':') ? 'right' : null));
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && !isBlank(lines[i]) && !startsBlock(lines[i]); i += 1) {
        const row = cells(lines[i]).slice(0, head.length);
        while (row.length < head.length) row.push([]);
        rows.push(row);
      }
      blocks.push({ type: 'table', align, head, rows });
      continue;
    }

    const words = [];
    let level = 0;
    while (i < lines.length && !isBlank(lines[i])) {
      if (words.length) {
        const under = /^ {0,3}(?:(=+)|-+)[ \t]*$/.exec(lines[i]);
        if (under) { level = under[1] ? 1 : 2; i += 1; break; }
        if (startsBlock(lines[i], lines[i + 1])) break;
      }
      words.push(lines[i++].trimStart());
    }
    const body = words.join('\n').trimEnd();
    const tagged = /^<h([1-6])\b[^>]*>([^]*)<\/h\1>$/i.exec(body);
    if (tagged) blocks.push(makeHeading(Number(tagged[1]), tagged[2].trim(), ctx));
    else if (level) blocks.push(makeHeading(level, body, ctx));
    else {
      const inline = parseInline(body, ctx);
      // Nothing is left of a paragraph that was only <div> or <p align="center">.
      if (inline.some((node) => typeof node !== 'string' || node.trim())) blocks.push({ type: 'paragraph', inline });
    }
  }
  return blocks;
}

function takeList(lines, from, ctx, depth) {
  const kindOf = (marker) => marker[marker.length - 1];
  const first = ITEM_RE.exec(lines[from]);
  const kind = kindOf(first[2]);
  const ordered = /\d/.test(first[2]);
  const items = [];
  let loose = false;
  let i = from;
  while (i < lines.length) {
    const match = ITEM_RE.exec(lines[i]);
    if (!match || kindOf(match[2]) !== kind || HR_RE.test(lines[i])) break;
    const base = indentOf(lines[i]);
    const gap = match[3] ? indentOf(match[3]) : 1;
    const inside = base + match[2].length + (gap > 4 ? 1 : gap);
    const body = [match[4] === undefined ? '' : ' '.repeat(gap > 4 ? gap - 1 : 0) + match[4]];
    let blank = false;
    for (i += 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (isBlank(line)) { blank = true; body.push(''); continue; }
      const indent = indentOf(line);
      // Many people indent by two under "1.", which is one short of what the rules ask for.
      const nested = ITEM_RE.test(line) && indent >= base + 2;
      if (indent >= inside || nested) body.push(dedent(line, Math.min(indent, inside)));
      else if (!blank && !ITEM_RE.test(line) && !startsBlock(line, lines[i + 1])) body.push(line.trimStart());
      else break;
      blank = false;
    }
    const next = i < lines.length ? ITEM_RE.exec(lines[i]) : null;
    if (blank && next && kindOf(next[2]) === kind) loose = true;
    while (body.length > 1 && isBlank(body[body.length - 1])) body.pop();
    const task = /^\[([ xX])\][ \t]+/.exec(body[0]);
    if (task) body[0] = body[0].slice(task[0].length);
    items.push({ checked: task ? task[1] !== ' ' : null, blocks: parseBlocks(body, ctx, depth + 1) });
  }
  return { next: i, list: { type: 'list', ordered, start: ordered ? parseInt(first[2], 10) : null, loose, items } };
}

function makeHeading(level, text, ctx) {
  const inline = parseInline(text, ctx);
  const plain = plainText(inline).trim();
  const slug = plain.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-') || 'section';
  const used = ctx.slugs.get(slug) || 0;
  ctx.slugs.set(slug, used + 1);
  const id = used ? `${slug}-${used}` : slug;
  ctx.headings.push({ level, id, text: plain });
  return { type: 'heading', level, id, inline };
}

/** The words in a list of inline nodes, without the styling. */
export function plainText(inline) {
  return inline.map((node) => {
    if (typeof node === 'string') return node;
    if (node.type === 'break') return ' ';
    return node.text ?? node.alt ?? (node.children ? plainText(node.children) : '');
  }).join('');
}

/* ---------- Markdown: inside a line ---------- */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  middot: '·', bull: '•', rarr: '→', larr: '←', uarr: '↑', darr: '↓', times: '×', check: '✓', laquo: '«', raquo: '»', deg: '°', euro: '€',
};
const TAGS = { b: 'strong', strong: 'strong', i: 'em', em: 'em', s: 'del', del: 'del', strike: 'del', kbd: 'kbd', sub: 'sub', sup: 'sup', mark: 'mark', u: 'u', ins: 'u' };
const PUNCTUATION = /[\p{P}\p{S}]/u;
const MAX_LABEL = 4000;

const attribute = (attrs, name) => {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attrs);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3]) : '';
};

function decodeEntities(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\uFFFD';
  });
}

/** Where the bracket opened at `from` closes, or -1. */
function closingBracket(text, from) {
  let depth = 0;
  const end = Math.min(text.length, from + MAX_LABEL);
  for (let i = from; i < end; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '`') {
      const run = /`+/y;
      run.lastIndex = i;
      const ticks = run.exec(text)[0];
      const close = text.indexOf(ticks, i + ticks.length);
      i = close > 0 && close < end ? close + ticks.length - 1 : i + ticks.length - 1;
    } else if (text[i] === '[') depth += 1;
    else if (text[i] === ']' && --depth === 0) return i;
  }
  return -1;
}

/** The "(address "title")" at `from`: { href, next } or null. */
function linkAddress(text, from) {
  let i = from + 1;
  while (/\s/.test(text[i] || '')) i += 1;
  let href = '';
  if (text[i] === '<') {
    const end = text.indexOf('>', i);
    if (end < 0) return null;
    href = text.slice(i + 1, end);
    i = end + 1;
  } else {
    let depth = 0;
    for (; i < text.length && !/\s/.test(text[i]); i += 1) {
      if (text[i] === '\\' && text[i + 1]) i += 1;
      else if (text[i] === '(' && ++depth > 32) return null;
      else if (text[i] === ')' && --depth < 0) break;
      href += text[i];
    }
  }
  const rest = /\s*(?:"[^"]*"|'[^']*')?\s*\)/y;
  rest.lastIndex = i;
  return rest.test(text) ? { href: decodeEntities(href), next: rest.lastIndex } : null;
}

/**
 * Text as a list of strings and nodes: { type: 'strong' | 'em' | 'del' | 'kbd' | 'sub' | 'sup' | 'mark' | 'u', children },
 * { type: 'code', text }, { type: 'link', href, children }, { type: 'image', src, alt, width }, { type: 'break' }
 * and { type: 'note', label, number }.
 */
function parseInline(text, ctx, depth = 0, inLink = false) {
  if (depth > MAX_DEPTH) return [text];
  const out = [];
  let plain = '';
  let i = 0;
  const flush = () => { if (plain) out.push(plain); plain = ''; };
  const add = (node, next) => { flush(); out.push(node); i = next; };
  const inner = (part, link = inLink) => parseInline(part, ctx, depth + 1, link);
  const at = (re) => { re.lastIndex = i; return re.exec(text); };

  while (i < text.length) {
    const char = text[i];
    if (char === '\\') {
      const next = text[i + 1];
      if (next === '\n') { add({ type: 'break' }, i + 2); continue; }
      if (next && /[!-/:-@[-`{-~]/.test(next)) { plain += next; i += 2; continue; }
    } else if (char === '\n') {
      if (/ {2,}$/.test(plain.slice(-8))) { plain = plain.trimEnd(); add({ type: 'break' }, i + 1); } else { plain = `${plain.trimEnd()} `; i += 1; }
      continue;
    } else if (char === '`') {
      const ticks = at(/`+/y)[0];
      let end = i + ticks.length;
      for (;;) {
        end = text.indexOf(ticks, end);
        if (end < 0 || text[end + ticks.length] !== '`') break;
        while (text[end] === '`') end += 1;
      }
      if (end > 0) {
        const code = text.slice(i + ticks.length, end).replaceAll('\n', ' ');
        add({ type: 'code', text: /^ .*[^ ].* $/.test(code) ? code.slice(1, -1) : code }, end + ticks.length);
      } else { plain += ticks; i += ticks.length; }
      continue;
    } else if (char === '[' || (char === '!' && text[i + 1] === '[')) {
      const image = char === '!';
      const open = image ? i + 1 : i;
      const note = !image && at(/\[\^([^\]\s]+)\]/y);
      if (note && ctx.noteText.has(labelKey(note[1]))) {
        const label = labelKey(note[1]);
        if (!ctx.noteOrder.includes(label)) ctx.noteOrder.push(label);
        add({ type: 'note', label, number: ctx.noteOrder.indexOf(label) + 1 }, i + note[0].length);
        continue;
      }
      const close = closingBracket(text, open);
      if (close > 0) {
        const label = text.slice(open + 1, close);
        let found = text[close + 1] === '(' ? linkAddress(text, close + 1) : null;
        if (!found) {
          const end = text[close + 1] === '[' ? closingBracket(text, close + 1) : -1;
          const key = end > close + 2 ? text.slice(close + 2, end) : label;
          const href = ctx.links.get(labelKey(key));
          if (href) found = { href, next: end > 0 ? end + 1 : close + 1 };
        }
        if (found && image) { add({ type: 'image', src: found.href, alt: plainText(inner(label)), width: '' }, found.next); continue; }
        if (found && !inLink) { add({ type: 'link', href: found.href, children: inner(label, true) }, found.next); continue; }
      }
      plain += image ? '![' : '[';
      i = open + 1;
      continue;
    } else if (char === '<') {
      const auto = at(/<((?:https?:\/\/|mailto:)[^\s<>]+|[\w.+-]+@[\w-]+\.[\w.-]+)>/iy);
      if (auto) {
        add({ type: 'link', href: /^(?:https?|mailto):/i.test(auto[1]) ? auto[1] : `mailto:${auto[1]}`, children: [auto[1]] }, i + auto[0].length);
        continue;
      }
      if (text.startsWith('<!--', i)) {
        const end = text.indexOf('-->', i);
        flush();
        i = end < 0 ? text.length : end + 3;
        continue;
      }
      const tag = at(/<(\/?)([a-z][a-z0-9-]*)((?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?)>/iy) || at(/<()(br|hr)\s*\/>/iy);
      if (tag) {
        const name = tag[2].toLowerCase();
        const next = i + tag[0].length;
        if (tag[1]) { i = next; continue; }
        if (name === 'br') { add({ type: 'break' }, next); continue; }
        if (name === 'img') { add({ type: 'image', src: attribute(tag[3], 'src'), alt: attribute(tag[3], 'alt'), width: attribute(tag[3], 'width') }, next); continue; }
        if (Object.hasOwn(TAGS, name) || name === 'code' || (name === 'a' && !inLink)) {
          const close = new RegExp(`</${name}\\s*>`, 'ig');
          close.lastIndex = next;
          const end = close.exec(text);
          if (end) {
            const children = inner(text.slice(next, end.index), name === 'a' || inLink);
            const href = name === 'a' && attribute(tag[3], 'href');
            if (name === 'code') add({ type: 'code', text: plainText(children) }, close.lastIndex);
            else if (name !== 'a') add({ type: TAGS[name], children }, close.lastIndex);
            else if (href) add({ type: 'link', href, children }, close.lastIndex);
            else i = next;
            continue;
          }
        }
        i = next; // any other tag is left out, and what it holds is kept
        continue;
      }
    } else if (char === '&') {
      const entity = at(/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z]+);/iy);
      if (entity) { plain += decodeEntities(entity[0]); i += entity[0].length; continue; }
    } else if (char === '*' || char === '_' || char === '~') {
      const run = at(/([*_~])\1*/y)[0];
      const before = text[i - 1] || ' ';
      const after = text[i + run.length] || ' ';
      const left = !/\s/.test(after) && (!PUNCTUATION.test(after) || /\s/.test(before) || PUNCTUATION.test(before));
      const right = !/\s/.test(before) && (!PUNCTUATION.test(before) || /\s/.test(after) || PUNCTUATION.test(after));
      const word = char === '_';
      flush();
      out.push({
        mark: char, count: run.length,
        opens: left && (!word || !right || PUNCTUATION.test(before)),
        closes: right && (!word || !left || PUNCTUATION.test(after)),
      });
      i += run.length;
      continue;
    } else if (!inLink && (char === 'h' || char === 'w') && !/[\p{L}\p{N}_]/u.test(text[i - 1] || ' ')) {
      const url = at(/(?:https?:\/\/|www\.)[^\s<]+/y);
      if (url) {
        let href = url[0].replace(/[?!.,:;*_~'"]+$/, '');
        while (href.endsWith(')') && href.split(')').length > href.split('(').length) href = href.slice(0, -1);
        if (href.length > 8) {
          add({ type: 'link', href: href.startsWith('www.') ? `https://${href}` : href, children: [href] }, i + href.length);
          continue;
        }
      }
    }
    plain += char;
    i += 1;
  }
  flush();
  return pairMarks(out);
}

/** Turns pairs of * _ and ~ into nodes, and what is left of them back into text. */
function pairMarks(out) {
  for (let close = 0; close < out.length; close += 1) {
    const closer = out[close];
    if (!closer.mark || !closer.closes) continue;
    let open = close - 1;
    for (const last = Math.max(0, close - 500); open >= last; open -= 1) {
      const opener = out[open];
      if (opener.mark !== closer.mark || !opener.opens) continue;
      if (closer.mark === '~' ? opener.count === closer.count && closer.count < 3
        : !((opener.closes || closer.opens) && (opener.count + closer.count) % 3 === 0 && (opener.count % 3 || closer.count % 3))) break;
      if (open === last) { open = -1; break; }
    }
    if (open < 0 || !out[open].mark || out[open].mark !== closer.mark || !out[open].opens) continue;
    const opener = out[open];
    const size = closer.mark === '~' ? closer.count : Math.min(2, opener.count, closer.count);
    const node = { type: closer.mark === '~' ? 'del' : size === 2 ? 'strong' : 'em', children: tidy(out.slice(open + 1, close)) };
    opener.count -= size;
    closer.count -= size;
    const kept = [...(opener.count ? [opener] : []), node, ...(closer.count ? [closer] : [])];
    out.splice(open, close - open + 1, ...kept);
    close = open + kept.length - (closer.count ? 2 : 1);
  }
  return tidy(out);
}

function tidy(nodes) {
  const out = [];
  for (const node of nodes) {
    const next = node.mark ? node.mark.repeat(node.count) : node;
    if (typeof next === 'string' && typeof out[out.length - 1] === 'string') out[out.length - 1] += next;
    else out.push(next);
  }
  return out;
}

/* ---------- Source code ---------- */

const STRING = String.raw`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?`;
const NUMBER = String.raw`\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\w*`;
const CALL = String.raw`\b[A-Za-z_$][\w$]*(?=\()`;
const TYPE = String.raw`\b[A-Z][\w$]*`;
const BLOCK_COMMENT = String.raw`\/\*[^]*?(?:\*\/|$(?![^]))`;
const HASH_COMMENT = String.raw`(?<=^|\s)#.*`;
const words = (list) => String.raw`\b(?:${list.trim().split(/\s+/).join('|')})\b`;

// Each language is a list of [class, pattern]. The first pattern that fits at a place wins.
const LANGUAGES = {
  js: [
    ['com', String.raw`\/\/.*|${BLOCK_COMMENT}`],
    ['str', String.raw`${STRING}|${'`(?:\\\\[^]|[^`\\\\])*`?'}`],
    ['str', String.raw`(?<=(?:^|[=(,:[!&|?{};]|\breturn)\s*)\/(?![*\/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\/\\[\n])+\/[a-z]*`],
    ['num', NUMBER],
    ['key', words(`abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false
      finally for from function get if implements import in instanceof interface keyof let new null of private protected public readonly return
      satisfies set static super switch this throw true try type typeof undefined var void while yield`)],
    ['fn', CALL], ['typ', TYPE],
  ],
  c: [
    ['com', String.raw`\/\/.*|${BLOCK_COMMENT}`],
    ['str', String.raw`"""[^]*?(?:"""|$(?![^]))|"(?:\\.|[^"\\\n])*"?|'(?:\\.[^'\n]*|[^'\\\n])'|${'`[^`]*`?'}`],
    ['key', String.raw`^[ \t]*#[ \t]*\w+|@\w+`],
    ['num', NUMBER],
    ['key', words(`abstract as async auto await bool boolean break byte case catch chan char class const constexpr continue data default defer delete do
      double dyn else enum explicit export extends extension extern false fallthrough final finally float fn for foreach func function get go goto guard
      if impl implements import in init inline int interface internal is lateinit lazy let long loop map match mod move mut namespace new nil null
      nullptr object open operator out override package private protected protocol pub public range readonly ref return sealed select self Self set
      short signed sizeof static string struct super suspend switch template this throw throws trait true try type typedef typename typeof union
      unsafe unsigned use using val var virtual void volatile when where while yield`)],
    ['fn', CALL], ['typ', TYPE],
  ],
  py: [
    ['com', HASH_COMMENT],
    ['str', String.raw`(?:\b[rbfuRBFU]{1,2})?(?:"""[^]*?(?:"""|$(?![^]))|'''[^]*?(?:'''|$(?![^]))|${STRING})`],
    ['key', String.raw`@[\w.]+`],
    ['num', NUMBER],
    ['key', words(`and as assert async await begin break case class continue def del do elif else elsif end ensure except False finally for from global if
      import in is lambda match module nil None nonlocal not or pass raise require rescue return self super then True true false try unless until when
      while with yield`)],
    ['fn', CALL], ['typ', TYPE],
  ],
  sh: [
    ['com', String.raw`${HASH_COMMENT}|<#[^]*?(?:#>|$(?![^]))`],
    ['str', String.raw`"(?:[\\${'`'}][^]|[^"\\${'`'}])*"?|'[^']*'?`],
    ['typ', String.raw`\$(?:\{[^}\n]*\}|[\w:]+|[@*#?$!-])`],
    ['key', String.raw`(?<=^|\s)(?:if|then|else|elif|elseif|fi|for|foreach|while|until|do|done|case|esac|in|function|return|exit|local|export|set|source|param|try|catch|finally|throw|break|continue|sudo|begin|process|end)(?=\s|;|$|\(|\{)`],
    ['fn', String.raw`\b[A-Z][a-z]+-[A-Z]\w+|(?<=\s)--?[A-Za-z][\w-]*`],
    ['num', NUMBER],
  ],
  conf: [
    ['com', String.raw`${HASH_COMMENT}|^[ \t]*;.*`],
    ['key', String.raw`^[ \t]*\[[^\n]*\][ \t]*$`],
    ['prop', String.raw`^[ \t]*(?:- +)*(?:"[^"\n]*"|'[^'\n]*'|[\w.\/$-]+)(?=[ \t]*[:=])`],
    ['str', STRING],
    ['num', String.raw`(?<=[\s:=[,])-?\d[\d_.:T+-]*(?=[\s,\]]|$)`],
    ['key', String.raw`(?<=[\s:=[,])(?:true|false|null|yes|no|on|off)(?=[\s,\]]|$)|^[A-Z]+(?=[ \t])`],
  ],
  json: [
    ['com', String.raw`\/\/.*|${BLOCK_COMMENT}`],
    ['prop', String.raw`"(?:\\.|[^"\\\n])*"(?=\s*:)`],
    ['str', STRING],
    ['num', String.raw`-?\b\d[\d.eE+-]*`],
    ['key', words('true false null')],
  ],
  css: [
    ['com', String.raw`${BLOCK_COMMENT}|(?<=^|\s)\/\/.*`],
    ['str', STRING],
    ['key', String.raw`@[\w-]+|!important`],
    ['num', String.raw`#[\da-fA-F]{3,8}\b|-?\b\d[\d.]*(?:%|[a-z]+)?`],
    ['prop', String.raw`[\w-]+(?=[ \t]*:[ \t])`],
    ['typ', String.raw`[.#][A-Za-z_][\w-]*|::?[a-z-]+`],
    ['fn', String.raw`[\w-]+(?=\()`],
  ],
  markup: [
    ['com', String.raw`<!--[^]*?(?:-->|$(?![^]))|<[!?][^>]*>`],
    ['key', String.raw`<\/?[A-Za-z][\w:.-]*|\/?>`],
    ['prop', String.raw`(?<=\s)[\w:@.-]+(?==["'{])`],
    ['str', String.raw`(?<==)(?:"[^"]*"|'[^']*')`],
    ['num', '&#?\\w+;'],
  ],
  sql: [
    ['com', String.raw`--.*|${BLOCK_COMMENT}`],
    ['str', STRING],
    ['num', NUMBER],
    ['key', words(`${['select from where insert into values update set delete create table index view drop alter add column primary key foreign references not null',
      'default unique check join left right inner outer full cross on group by order having limit offset union all distinct as and or in is like between exists case',
      'when then else end if begin commit rollback transaction with returning constraint cascade asc desc local function return do while for nil true false repeat',
      'until elseif module let data type instance integer text real boolean'].join(' ').split(' ').flatMap((w) => [w, w.toUpperCase()]).join(' ')}`)],
    ['fn', CALL],
  ],
  diff: [
    ['com', String.raw`^(?:diff|index|---|\+\+\+|new file|deleted file|similarity|rename) ?.*`],
    ['key', '^@@.*'], ['add', String.raw`^\+.*`], ['bad', '^-.*'],
  ],
  md: [
    ['com', String.raw`^[ \t]*(?:${'`'}{3}|~{3}).*|<!--[^]*?(?:-->|$(?![^]))`],
    ['key', '^#{1,6} .*'],
    ['str', '`[^`\\n]+`'],
    ['prop', String.raw`!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/[^\s)>]+`],
    ['num', String.raw`^[ \t]*(?:[-*+]|\d+[.)])(?=[ \t])|^[ \t]*>`],
    ['typ', String.raw`\*\*[^*\n]+\*\*`],
  ],
  log: [
    ['com', String.raw`^\[?\d{4}-\d\d-\d\d(?:[T ][\d:.,]+)?(?:Z|[+-]\d\d:?\d\d)?\]?|\b(?:DEBUG|TRACE|debug|trace)\b`],
    ['bad', String.raw`\b(?:ERROR|FATAL|CRITICAL|FAILED|Error|error|fatal|failed|ERR!?)\b`],
    ['num', String.raw`\b(?:WARN(?:ING)?|warn(?:ing)?|Warning)\b`],
    ['add', String.raw`\b(?:INFO|info|OK|SUCCESS|success)\b`],
    ['str', String.raw`"[^"\n]*"|https?:\/\/\S+`],
  ],
};

const LANGUAGE_NAMES = {
  js: 'js mjs cjs jsx ts mts cts tsx javascript typescript node',
  c: `c h cc cpp cxx hpp cs java kt kts scala groovy gradle swift m mm go golang rs rust dart php proto fs vb csharp kotlin c++ objc graphql gql zig`,
  py: 'py python rb ruby r jl ex exs erl elixir gemfile rakefile brewfile',
  sh: 'sh bash zsh fish shell console ps1 psm1 psd1 powershell pwsh bat cmd pl .zshrc .zprofile .zshenv .bashrc .bash_profile .profile',
  conf: `yaml yml toml ini cfg conf properties tf hcl nix service desktop cmake mk lock dockerfile makefile justfile procfile caddyfile docker make
    .editorconfig .gitconfig .gitmodules .npmrc codeowners`,
  json: 'json jsonc json5 jsonl ndjson webmanifest .prettierrc .eslintrc',
  css: 'css scss sass less',
  markup: 'html htm xml svg plist vue svelte astro',
  sql: 'sql lua hs haskell',
  diff: 'diff patch',
  md: 'md markdown readme',
  log: 'log',
};
const LANGUAGE_OF = new Map(Object.entries(LANGUAGE_NAMES).flatMap(([lang, names]) => names.split(/\s+/).map((name) => [name, lang])));
const compiled = new Map();

/** The language of a file name or of the word after ```, or '' when it isn't known. */
export function languageOf(name) {
  const lower = String(name).toLowerCase();
  return LANGUAGE_OF.get(lower) || (lower.lastIndexOf('.') > 0 ? LANGUAGE_OF.get(lower.slice(lower.lastIndexOf('.') + 1)) : '') || '';
}

/** `text` as lines, each a list of [class or '', text]. */
export function highlightLines(text, lang) {
  const rules = LANGUAGES[lang];
  if (!rules) return text.split('\n').map((line) => (line ? [['', line]] : []));
  if (!compiled.has(lang)) compiled.set(lang, new RegExp(rules.map(([, source]) => `(${source})`).join('|'), 'gm'));
  const lines = [[]];
  const add = (cls, part) => part.split('\n').forEach((piece, i) => {
    if (i) lines.push([]);
    if (piece) lines[lines.length - 1].push([cls, piece]);
  });
  let last = 0;
  for (const match of text.matchAll(compiled.get(lang))) {
    if (!match[0]) continue;
    if (match.index > last) add('', text.slice(last, match.index));
    add(rules[match.findIndex((group, i) => i > 0 && group !== undefined) - 1][0], match[0]);
    last = match.index + match[0].length;
  }
  if (last < text.length) add('', text.slice(last));
  return lines;
}

/* ---------- Tables ---------- */

/** The rows of a CSV or TSV file. What separates the cells is found by looking at the first line. */
export function parseTable(text) {
  const source = text.replace(/^\uFEFF/, '');
  const [first] = source.split('\n', 1);
  const bare = first.replace(/"[^"]*"/g, '');
  const separator = bare.includes('\t') ? '\t' : [';', ',', '|'].reduce((best, char) => (bare.split(char).length > bare.split(best).length ? char : best), ',');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    if (row.length > 1 || cell) rows.push(row);
    row = [];
    cell = '';
  };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (source[i + 1] === '"') { cell += '"'; i += 1; }
      else quoted = false;
    } else if (char === '"' && !cell) quoted = true;
    else if (char === separator) { row.push(cell); cell = ''; }
    else if (char === '\n') endRow();
    else if (char !== '\r') cell += char;
  }
  if (cell || row.length) endRow();
  return rows;
}

/** A cell as a number, or NaN. Takes "1 234,5", "1,234.5", "12 %" and "$3". */
export function cellNumber(cell) {
  let text = cell.trim().replace(/^[$€£]\s?|\s?(?:%|kr|€)$/g, '').replace(/[\s\u00a0\u202f](?=\d{3}(?:\D|$))/g, '');
  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) text = text.replaceAll(',', '');
  else if (/^[+-]?\d+,\d+$/.test(text)) text = text.replace(',', '.');
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
}

/* ---------- ZIP ---------- */

/** Where the list of files is, read from the last bytes of a ZIP: { offset, size }, or null when it can't be read. */
export function zipDirectory(tail) {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    const size = view.getUint32(i + 12, true);
    const offset = view.getUint32(i + 16, true);
    return offset === 0xffffffff ? null : { offset, size };
  }
  return null;
}

/** The files in that list: { name, size, dir }. */
export function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = [];
  let i = 0;
  while (i + 46 <= bytes.length && view.getUint32(i, true) === 0x02014b50) {
    const length = view.getUint16(i + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(i + 46, i + 46 + length)).replaceAll('\\', '/');
    if (!name.startsWith('__MACOSX/')) entries.push({ name: name.replace(/\/$/, ''), size: view.getUint32(i + 24, true), dir: name.endsWith('/') });
    i += 46 + length + view.getUint16(i + 30, true) + view.getUint16(i + 32, true);
  }
  return entries;
}
