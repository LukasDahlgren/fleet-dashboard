import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cellNumber, decodeText, highlightLines, languageOf, linkTarget, parseMarkdown, parseTable, plainText, resolvePath, trimCut, zipDirectory, zipEntries,
} from '../hub/public/files-formats.js';

const blocks = (text) => parseMarkdown(text).blocks;
const inline = (text) => blocks(text)[0].inline;

/* ---------- Markdown ---------- */

test('markdown: styles inside a line', () => {
  assert.deepEqual(inline('**a *b* c** _d_ ~~e~~'), [
    { type: 'strong', children: ['a ', { type: 'em', children: ['b'] }, ' c'] }, ' ', { type: 'em', children: ['d'] }, ' ', { type: 'del', children: ['e'] },
  ]);
  assert.deepEqual(inline('***x***'), [{ type: 'em', children: [{ type: 'strong', children: ['x'] }] }]);
  for (const plain of ['snake_case_name', '2 * 3 * 4', 'a ** b', '~/code and ~/bin', '[ ] [x', 'a & b']) assert.deepEqual(inline(plain), [plain]);
  assert.deepEqual(inline('`a * b` \\*c\\* &amp; &#8364;'), [{ type: 'code', text: 'a * b' }, ' *c* & €']);
  assert.deepEqual(inline('``a ` b``'), [{ type: 'code', text: 'a ` b' }]);
  assert.deepEqual(inline('one  \ntwo\nthree'), ['one', { type: 'break' }, 'two three']);
});

test('markdown: links and pictures', () => {
  assert.deepEqual(inline('[a](b.md "t") ![c](d.png)'), [{ type: 'link', href: 'b.md', children: ['a'] }, ' ', { type: 'image', src: 'd.png', alt: 'c', width: '' }]);
  assert.deepEqual(inline('[a][ref] [ref]\n\n[Ref]: https://x.y').map((n) => n.href), ['https://x.y', undefined, 'https://x.y']);
  assert.deepEqual(inline('See https://x.y/a_(b). Or <https://z.y>').filter((n) => n.href).map((n) => n.href), ['https://x.y/a_(b)', 'https://z.y']);
  assert.deepEqual(inline('[![b](https://x/b.svg)](https://x)')[0], { type: 'link', href: 'https://x', children: [{ type: 'image', src: 'https://x/b.svg', alt: 'b', width: '' }] });
  const { blocks: [first], notes } = parseMarkdown('Hi[^1].\n\n[^1]: The **note**');
  assert.deepEqual(first.inline[1], { type: 'note', label: '1', number: 1 });
  assert.equal(plainText(notes[0].blocks[0].inline), 'The note');
});

test('markdown: lists, tasks and what is nested in them', () => {
  const [list, tasks] = blocks('1. a\n  - b\n  - c\n2. d\n\n   more\n\n- [x] done\n- [ ] not');
  assert.deepEqual([list.ordered, list.start, list.items.length], [true, 1, 2]);
  assert.deepEqual(list.items[0].blocks.map((b) => b.type), ['paragraph', 'list']);
  assert.equal(list.items[0].blocks[1].items.length, 2);
  assert.deepEqual(list.items[1].blocks.map((b) => plainText(b.inline)), ['d', 'more']);
  assert.deepEqual(tasks.items.map((item) => item.checked), [true, false]);
  assert.equal(blocks('3) x')[0].start, 3);
  const [withCode] = blocks('- a\n\n  ```js\n  let x;\n    y;\n  ```\n- b');
  assert.deepEqual(withCode.items[0].blocks[1], { type: 'code', lang: 'js', text: 'let x;\n  y;' });
});

test('markdown: headings, code, tables, quotes and the rest', () => {
  const { headings } = parseMarkdown('# Å b! ##\n\nTwo\n---\n\n# Å b!\n\n```\n# not one\n```');
  assert.deepEqual(headings, [{ level: 1, id: 'å-b', text: 'Å b!' }, { level: 2, id: 'two', text: 'Two' }, { level: 1, id: 'å-b-1', text: 'Å b!' }]);
  const [table] = blocks('| a | b |\n|:-:|--:|\n| x \\| y | `z` |\n| only |');
  assert.deepEqual([table.align, table.head, table.rows], [['center', 'right'], [['a'], ['b']], [[['x | y'], [{ type: 'code', text: 'z' }]], [['only'], []]]]);
  const [quote, rule, code] = blocks('> [!WARNING]\n> careful\n\n***\n\n    a\n      b');
  assert.deepEqual([quote.callout, quote.blocks.length, rule.type, code.text], ['warning', 1, 'rule', 'a\n  b']);
  const { meta, blocks: rest } = parseMarkdown('---\ntitle: "Hi"\ntags:\n  - a\n  - b\n---\nText');
  assert.deepEqual([meta, rest.length], [[['title', 'Hi'], ['tags', 'a, b']], 1]);
  assert.equal(parseMarkdown('---\n\ntext\n\n---').meta, null);
});

test('markdown: HTML is read for what it means and never passed on', () => {
  assert.deepEqual(blocks('<script>\nalert(1)\n</script>\n\n<!-- note\n-->\n\n<div align="center">\n\n</div>'), []);
  const [title, body] = blocks('<h1 align="center">Name</h1>\n\n<p><img src="a.png" width="20" onerror="x()"> H<sub>2</sub>O <blink>old</blink><br/>new</p>');
  assert.deepEqual([title.type, title.level, title.id], ['heading', 1, 'name']);
  assert.deepEqual(body.inline, [{ type: 'image', src: 'a.png', alt: '', width: '20' }, ' H', { type: 'sub', children: ['2'] }, 'O ', 'old', { type: 'break' }, 'new'].reduce((all, node) => {
    if (typeof node === 'string' && typeof all.at(-1) === 'string') all[all.length - 1] += node; else all.push(node);
    return all;
  }, []));
  const [details] = blocks('<details open>\n<summary>More</summary>\n\n- a\n</details>');
  assert.deepEqual([details.open, details.summary, details.blocks[0].type], [true, ['More'], 'list']);
});

test('markdown: awkward files don\'t freeze the page', () => {
  const started = performance.now();
  for (const bit of ['*', '[', '`a', '<a>', '> ', '- ', '![a](', '<b>', '*a**b', '<details>', '&', '(', '|']) assert.doesNotThrow(() => parseMarkdown(bit.repeat(4000)), bit);
  assert.ok(performance.now() - started < 5000);
});

test('markdown: links only go to the web, a place in the file or another file', () => {
  for (const bad of ['javascript:alert(1)', ' JaVaScRiPt:x', 'java\nscript:x', '\u0001javascript:x', 'data:text/html,x', 'file:///etc/passwd', 'vbscript:x', 'C:\\x', '', null]) assert.equal(linkTarget(bad), null, String(bad));
  assert.deepEqual(linkTarget('https://x.y/#a'), { web: 'https://x.y/#a' });
  assert.deepEqual(linkTarget('//x.y'), { web: 'https://x.y' });
  assert.deepEqual(linkTarget('#a%20b'), { anchor: 'a b' });
  assert.deepEqual(linkTarget('../my%20file.md?x=1#top'), { file: '../my file.md', anchor: 'top' });
  assert.equal(resolvePath('a/b', '../c/./d.md'), 'a/c/d.md');
  assert.equal(resolvePath('a', '/d.md'), 'd.md');
  assert.equal(resolvePath('a', '..'), '');
  assert.equal(resolvePath('a', '../../d.md'), null);
});

/* ---------- Everything else ---------- */

test('code: colored text is still the same text', () => {
  const samples = {
    js: 'const a = /[\'"`]/g; // hi\nfoo(`x\n${y}`, 0x1f); /* open', py: "@x\ndef f(a):\n  '''doc\n  '''  # it's\n", sh: 'if [ "$A" ]; then\n  echo \'x\' # c\nfi',
    conf: '[a]\nkey = "v" # c\n- b: 12', json: '{"a": [1, -2.5e3, null]}', css: '@media x { .a:hover { color: #fff; } }', markup: '<!-- c --><a href="x">don\'t</a>',
    sql: "SELECT * FROM t -- c\nWHERE a = 'b'", diff: '--- a\n+++ b\n@@ 1 @@\n-x\n+y', md: '# T\n- `a` **b**', log: '2026-01-01T10:00:00Z ERROR "x"', c: '#include <a>\nchar c = \'\\n\'; fn(1)', none: 'a\n\nb',
  };
  for (const [lang, text] of Object.entries(samples)) assert.equal(highlightLines(text, lang).map((line) => line.map(([, part]) => part).join('')).join('\n'), text, lang);
  const js = highlightLines(samples.js, 'js');
  assert.deepEqual(js[0].map(([cls]) => cls), ['key', '', 'str', '', 'com']);
  assert.deepEqual([js[1].at(-1), js[2][0]], [['str', '`x'], ['str', '${y}`']]);
  assert.deepEqual(['a.TS', 'Dockerfile', 'python', 'x.unknown', '.zshrc', ''].map(languageOf), ['js', 'conf', 'py', '', 'sh', '']);
});

test('tables: separators, quotes and numbers', () => {
  assert.deepEqual(parseTable('a;b\r\n"x;1\n2";"q""r"\r\n\r\n1;'), [['a', 'b'], ['x;1\n2', 'q"r'], ['1', '']]);
  assert.deepEqual(parseTable('a\tb, c\n1\t2'), [['a', 'b, c'], ['1', '2']]);
  assert.deepEqual(parseTable(''), []);
  assert.deepEqual(['1 234,5', '1,234.5', '-3', '12 %', '$3.50', '1e3'].map(cellNumber), [1234.5, 1234.5, -3, 12, 3.5, 1000]);
  for (const text of ['', '2026-01-01', '1.2.3', 'x1']) assert.ok(Number.isNaN(cellNumber(text)), text);
});

test('text: encodings, line ends and cut files', () => {
  assert.equal(decodeText(Buffer.from('\uFEFFhå\r\n', 'utf16le')), 'hå\n');
  assert.equal(decodeText(Buffer.from('a\r\nb\rc')), 'a\nb\nc');
  assert.equal(trimCut('lf\nwhole\nha', { start: true, end: true }), 'whole');
  assert.equal(trimCut('no lines\uFFFD', { end: true }), 'no lines');
});

test('zip: reads the list at the end', () => {
  const entry = (name, size) => {
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt32LE(size, 24);
    head.writeUInt16LE(Buffer.byteLength(name), 28);
    return Buffer.concat([head, Buffer.from(name)]);
  };
  const list = Buffer.concat([entry('a/', 0), entry('a/ö.txt', 7), entry('__MACOSX/x', 1)]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(99, 16);
  assert.deepEqual(zipDirectory(Buffer.concat([list, end])), { offset: 99, size: list.length });
  assert.equal(zipDirectory(Buffer.alloc(100)), null);
  assert.deepEqual(zipEntries(list), [{ name: 'a', size: 0, dir: true }, { name: 'a/ö.txt', size: 7, dir: false }]);
  assert.deepEqual(zipEntries(list.subarray(0, 60)).length, 1);
});
