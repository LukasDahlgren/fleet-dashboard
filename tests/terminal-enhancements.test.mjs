import test from 'node:test';
import assert from 'node:assert/strict';
import { CURSOR, createLiveTerminals, formatDisplayCwd, parseOscMeta, parseScreen, screenDelta } from '../hub/terminal-live.mjs';
import { findInLine, searchPattern, splitPath, usefulTitle } from '../hub/public/terminal-enhancements.js';

const osc7 = (value, end = '\x07') => parseOscMeta(`$ \x1b]7;${value}${end}\x1b[1;3H`).cwd;

test('meta: reads the folder from OSC 7 on macOS and Linux', () => {
  assert.deepEqual(parseOscMeta('\x1b]7;file://host/Users/lukas/code/fleet\x07'), { cwd: '/Users/lukas/code/fleet', displayCwd: '~/code/fleet', title: null });
  assert.equal(osc7('file://host/home/lukas/a', '\x1b\\'), '/home/lukas/a');
  assert.equal(osc7('file:///home/lukas/My%20Files/%C3%A5'), '/home/lukas/My Files/å');
  assert.equal(osc7('file://host/'), '/');
  assert.equal(osc7('file://host/srv//www/'), '/srv/www');
  assert.equal(osc7('/plain/path%20kept'), '/plain/path%20kept'); // OSC 9 and 1337 give Rex a path, not a URL
  assert.equal(osc7('kitty-shell-cwd://host/a%20b'), '/a%20b');   // never encoded
});

test('meta: reads the folder from OSC 7 on Windows and WSL', () => {
  for (const value of ['file://PC/C:/Users/lukas/My%20Code', 'file:///c:/Users/lukas/My%20Code/', 'file://C:/Users/lukas/My%20Code', 'C:\\Users\\lukas\\My Code']) {
    assert.equal(osc7(value), 'C:\\Users\\lukas\\My Code', value);
  }
  assert.equal(osc7('file:///D:/'), 'D:\\');
  assert.equal(osc7('\\\\nas\\share'), '\\\\nas\\share');
  assert.equal(osc7('file://PC/mnt/c/Users/lukas'), '/mnt/c/Users/lukas');
  assert.equal(osc7('file://wsl.localhost/Ubuntu-24.04/home/lukas/code'), '/home/lukas/code');
  assert.equal(osc7('file://wsl$/Ubuntu-24.04'), '/');
});

test('meta: bad folders never throw or reach the clipboard', () => {
  assert.equal(osc7('file://host/tmp/100%'), '/tmp/100%');
  assert.equal(osc7('file://host/a%20b/%E0%A4%A/%ff'), '/a b/%E0%A4%A/%ff');
  assert.equal(osc7('file://host/tmp/x%0Arm%20-rf'), null); // would press Enter when pasted
  assert.equal(osc7('file://host/tmp/%1b[31m'), null);
  assert.equal(osc7(`file://host/${'a'.repeat(5000)}`), null);
  for (const value of ['', 'file://', 'file://host', 'relative/path', 'https://example.com/a']) assert.equal(osc7(value), null, value);
  assert.equal(parseOscMeta('\x1b]7;file://host/tmp').cwd, null); // cut off
  for (const value of [undefined, null, '']) assert.deepEqual(parseOscMeta(value), { cwd: null, displayCwd: null, title: null });
});

test('meta: reads the title from OSC 0 and 2, and the last one of each counts', () => {
  const title = (s) => parseOscMeta(s).title;
  assert.equal(title('\x1b]0;vim a;b\x07'), 'vim a;b');
  assert.equal(title('\x1b]2;npm test\x1b\\'), 'npm test');
  assert.equal(title('\x1b]1;icon\x07\x1b]8;;http://x\x07'), null);
  assert.equal(title('\x1b]0;old\x07text\x1b]2; new\t\u202etitle \x07'), 'new title');
  assert.equal(title('\x1b]0;old\x07\x1b]0;\x07'), null);
  assert.equal([...title(`\x1b]0;${'😀'.repeat(300)}\x07`)].length, 200);
  assert.deepEqual(parseOscMeta('\x1b]7;file://h/a\x07\x1b]2;t\x07\x1b]7;file://h/b\x07'), { cwd: '/b', displayCwd: '/b', title: 't' });
});

test('meta: shortens folders', () => {
  assert.equal(formatDisplayCwd('/Users/lukas'), '~');
  assert.equal(formatDisplayCwd('/home/lukas/code'), '~/code');
  assert.equal(formatDisplayCwd('/root/x'), '~/x');
  assert.equal(formatDisplayCwd('C:\\Users\\lukas\\code\\Lumex'), '~\\code\\Lumex');
  assert.equal(formatDisplayCwd('/Users/Shared/x'), '/Users/Shared/x');
  assert.equal(formatDisplayCwd('/etc/nginx'), '/etc/nginx');
  assert.equal(formatDisplayCwd('/'), '/');
  assert.equal(formatDisplayCwd(null), null);
  // A known home folder wins over the guess.
  assert.equal(formatDisplayCwd('/home/other/x', { home: '/home/lukas' }), '/home/other/x');
  assert.equal(formatDisplayCwd('/data/me/x', { home: '/data/me/' }), '~/x');
  assert.equal(formatDisplayCwd('/data/mean', { home: '/data/me' }), '/data/mean');
  // Long paths keep their start and as many of the last folders as fit.
  assert.equal(formatDisplayCwd('/home/l/one/two/three/four', { max: 14 }), '~/…/three/four');
  assert.equal(formatDisplayCwd('/var/lib/one/two/three', { max: 12 }), '/…/two/three');
  assert.equal(formatDisplayCwd(`/home/l/one/${'x'.repeat(80)}`), `~/…/${'x'.repeat(80)}`);
  assert.ok(formatDisplayCwd(`/home/l/${'folder/'.repeat(30)}end`).length <= 48);
});

test('meta: the screen is read as before', () => {
  const plain = 'a\r\n\x1b[31mb\x1b[0m\x1b[2;2H';
  const lines = [[['a', null, null, 0]], [['b', 1, null, 0], [' ', null, null, CURSOR]]];
  assert.deepEqual(parseScreen(plain, 2), lines);
  assert.deepEqual(parseScreen(`\x1b]0;title\x07${plain}\x1b]7;file://host/tmp\x1b\\`, 2), lines);
  assert.deepEqual(screenDelta(['a', 'b'], ['b', 'c'], 1), { drop: 1, keep: 1, lines: ['c'] });
});

/** A live terminal on a fake Rex. `rex` may be changed while it runs. */
async function watching(t, rex) {
  const live = createLiveTerminals({
    find: async () => 'session',
    remove: async () => {},
    call: async (_machine, _session, method, args) => {
      if (method === 'size') return { columns: 80, rows: 1 };
      if (method === 'format') { rex.args = args; return { content: rex.content }; }
      if (rex[method] instanceof Error) throw rex[method];
      return rex[method] ?? {};
    },
  });
  t.after(() => live.close());
  const join = async () => {
    const sent = [];
    let closed;
    await live.watch({ id: 'mac' }, {}, { writableLength: 0, writeHead() {}, write: (s) => sent.push(s), end() { closed(); }, on(_name, fn) { closed = fn; } });
    return (name) => sent.filter((s) => s.startsWith(`event: ${name}\n`)).map((s) => JSON.parse(s.split('data: ')[1]));
  };
  return { join };
}
const until = async (check) => { for (let i = 0; i < 400 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10)); assert.ok(check()); };

test('meta: viewers get it once, again when it changes, and when they join', async (t) => {
  const rex = { content: 'x\x1b]7;file://mac/Users/me/a\x1b\\', title: { title: 'zsh' }, process: { foreground: { cwd: '/Users/me/ignored' }, home: '/Users/me' } };
  const { join } = await watching(t, rex);
  const first = await join();
  const a = { cwd: '/Users/me/a', displayCwd: '~/a', title: 'zsh' };
  await until(() => first('meta').at(-1)?.title === 'zsh');
  assert.deepEqual(first('meta').at(-1), a);
  assert.equal(rex.args.extra_pwd, true); // without it Rex leaves OSC 7 out
  const count = first('meta').length;

  const second = await join();
  await until(() => second('meta').length === 1);
  assert.deepEqual(second('meta'), [a]);
  assert.deepEqual(Object.keys(second('screen')[0]), ['drop', 'keep', 'columns', 'lines']);

  // Only the folder changed, so there is nothing new on the screen.
  rex.content = 'x\x1b]7;file://mac/Users/me/b\x1b\\';
  await until(() => first('meta').length === count + 1);
  assert.equal(first('meta').at(-1).cwd, '/Users/me/b');
  assert.equal(first('screen').length, 1);
});

test('meta: without OSC 7 it is the folder of the program in front, and a failing look changes nothing', async (t) => {
  const rex = { content: 'x', process: { foreground: { name: 'top' }, ancestors: [{ cwd: '/srv/me/app' }], child: { cwd: '/' }, home: '/srv/me' } };
  const { join } = await watching(t, rex);
  const got = await join();
  await until(() => got('meta').length === 1);
  assert.deepEqual(got('meta')[0], { cwd: '/srv/me/app', displayCwd: '~/app', title: null });

  const old = { content: 'x', title: new Error('unknown method'), process: new Error('unknown method') };
  const other = await (await watching(t, old)).join();
  await until(() => other('screen').length === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(other('meta'), []);
});

test('search: finds plain text in any case', () => {
  const find = (text, query) => findInLine(text, searchPattern(query));
  assert.deepEqual(find('Error: an ERROR', 'error'), [[0, 5], [10, 15]]);
  assert.deepEqual(find('a.b axb [x]*', '.'), [[1, 2]]);
  assert.deepEqual(find('a [x]* (y)', '[X]*'), [[2, 6]]);
  assert.deepEqual(find('C:\\a\\b', '\\'), [[2, 3], [4, 5]]);
  assert.deepEqual(find('İİ x', 'x'), [[3, 4]]); // lower case would make this text longer
  assert.deepEqual(find('aaa', 'aa'), [[0, 2]]);
  assert.equal(searchPattern(''), null);
  for (const char of '.*+?^${}()|[]\\/-#&') assert.equal(find(`a${char}b`, char).length, 1, char);
});

test('header: keeps the last folder apart, and hides a title that repeats it', () => {
  assert.deepEqual(splitPath('~/code/fleet'), ['~/code/', 'fleet']);
  assert.deepEqual(splitPath('~\\code'), ['~\\', 'code']);
  assert.deepEqual([splitPath('~'), splitPath('/')], [['', '~'], ['', '/']]);
  const at = { cwd: '/home/me/fleet', displayCwd: '~/fleet' };
  assert.equal(usefulTitle({ ...at, title: 'me@pc: ~/fleet' }), '');
  assert.equal(usefulTitle({ ...at, title: 'npm test' }), 'npm test');
  assert.equal(usefulTitle({ title: 'vim' }), 'vim');
  assert.equal(usefulTitle(), '');
});
