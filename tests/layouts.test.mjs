import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { MAX_LAYOUT_IDS, readLayouts, validateLayout } from '../hub/layouts.mjs';
import { createPrefsStore } from '../hub/prefs.mjs';

const page = fs.readFileSync(new URL('../hub/public/index.html', import.meta.url), 'utf8');
const logic = page.match(/layout-logic:start[^\n]*\n([\s\S]*?)\/\* layout-logic:end/)[1];
const run = vm.runInNewContext(`${logic}; ({ arrangeIds, mergeOrder, groupServicesByParent })`);
const arrangeIds = (...args) => [...run.arrangeIds(...args)];
const mergeOrder = (...args) => [...run.mergeOrder(...args)];
const groupServicesByParent = (items) => [...run.groupServicesByParent(items)].map((r) => ({ id: r.item.id, isChild: r.isChild, isLastChild: r.isLastChild }));

test('layout order: the saved order wins, and something new shows up where it is by default', () => {
  assert.deepEqual(arrangeIds(['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(arrangeIds(['a', 'b', 'c'], ['c', 'a', 'b']), ['c', 'a', 'b']);
  assert.deepEqual(arrangeIds(['a', 'b', 'c'], ['c', 'gone', 'a']), ['c', 'a', 'b']);
  assert.deepEqual(arrangeIds(['new', 'a', 'b'], ['b', 'a']), ['new', 'b', 'a']);
  assert.deepEqual(arrangeIds(['a', 'new', 'newer', 'b'], ['b', 'a']), ['b', 'a', 'new', 'newer']);
  assert.deepEqual(arrangeIds([], ['a']), []);
});

test('layout order: moving things keeps the place of what is missing right now', () => {
  assert.deepEqual(mergeOrder(['b', 'a'], ['a', 'offline', 'b']), ['b', 'a', 'offline']);
  assert.deepEqual(mergeOrder(['b', 'a'], ['offline', 'a', 'b']), ['offline', 'b', 'a']);
  assert.deepEqual(mergeOrder(['b', 'a']), ['b', 'a']);
});

test('service grouping: attaches children under their parent and handles missing parents, chains and cycles', () => {
  assert.deepEqual(
    groupServicesByParent([
      { id: 'tailscale' },
      { id: 'lumex-sync', parentId: 'pc:lumex-browser' },
      { id: 'pc:lumex-browser' },
      { id: 'lumex-web', parentId: 'pc:lumex-browser' },
    ]),
    [
      { id: 'tailscale', isChild: false, isLastChild: false },
      { id: 'pc:lumex-browser', isChild: false, isLastChild: false },
      { id: 'lumex-sync', isChild: true, isLastChild: false },
      { id: 'lumex-web', isChild: true, isLastChild: true },
    ]
  );

  // When a parent is absent (e.g. hidden or off), its child renders cleanly as a top-level row.
  assert.deepEqual(
    groupServicesByParent([
      { id: 'lumex-sync', parentId: 'pc:lumex-browser' },
      { id: 'tailscale' },
    ]),
    [
      { id: 'lumex-sync', isChild: false, isLastChild: false },
      { id: 'tailscale', isChild: false, isLastChild: false },
    ]
  );

  // Multi-level chains flatten to a single level; cycles and self-parents stay top-level without dropping anything.
  assert.deepEqual(
    groupServicesByParent([
      { id: 'root' },
      { id: 'mid', parentId: 'root' },
      { id: 'leaf', parentId: 'mid' },
      { id: 'cyc-a', parentId: 'cyc-b' },
      { id: 'cyc-b', parentId: 'cyc-a' },
      { id: 'self', parentId: 'self' },
    ]),
    [
      { id: 'root', isChild: false, isLastChild: false },
      { id: 'mid', isChild: true, isLastChild: false },
      { id: 'leaf', isChild: true, isLastChild: true },
      { id: 'cyc-a', isChild: false, isLastChild: false },
      { id: 'cyc-b', isChild: false, isLastChild: false },
      { id: 'self', isChild: false, isLastChild: false },
    ]
  );
});

test('layouts: only ids and simple options are accepted', () => {
  assert.deepEqual(validateLayout({ surface: 'machine:pc', order: ['a', 'b', 'a'], hidden: ['b'], options: { size: 'big', on: false, n: 2 } }),
    { surface: 'machine:pc', layout: { order: ['a', 'b'], hidden: ['b'], options: { size: 'big', on: false, n: 2 } } });
  assert.equal(validateLayout({ surface: 'overview', order: [], hidden: [] }).layout, null);
  for (const bad of [null, {}, { surface: '__proto__' }, { surface: 'a b' }, { surface: 'x', order: 'a' }, { surface: 'x', hidden: [1] },
    { surface: 'x', order: ['a\n'] }, { surface: 'x', order: ['a'.repeat(301)] }, { surface: 'x', options: { a: {} } },
    { surface: 'x', options: { a: NaN } }, { surface: 'x', options: { 'a b': 1 } },
    { surface: 'x', order: Array.from({ length: MAX_LAYOUT_IDS + 1 }, (_, i) => `id${i}`) }]) {
    assert.throws(() => validateLayout(bad), Error, JSON.stringify(bad));
  }
  assert.deepEqual(readLayouts({ ok: { order: ['a'] }, bad: { order: 'a' }, 'also bad': { order: ['a'] }, empty: {} }), { ok: { order: ['a'], hidden: [], options: {} } });
  assert.deepEqual(readLayouts('nope'), {});
});

test('layouts: saved per surface, kept across restarts, and reset by an empty one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-layouts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'prefs.json');
  const store = createPrefsStore(file, ['pc']);
  store.setLayout({ surface: 'sidebar', order: ['b', 'a'], hidden: ['c'] });
  store.setLayout({ surface: 'overview', hidden: ['accounts'] });
  store.update({ pinnedProcesses: { pc: ['steam'] } });
  const saved = createPrefsStore(file, ['pc']).get();
  assert.deepEqual(saved.layouts, { sidebar: { order: ['b', 'a'], hidden: ['c'], options: {} }, overview: { order: [], hidden: ['accounts'], options: {} } });
  assert.deepEqual(saved.pinnedProcesses, { pc: ['steam'] });
  store.setLayout({ surface: 'sidebar' });
  assert.deepEqual(Object.keys(createPrefsStore(file, ['pc']).get().layouts), ['overview']);
});
