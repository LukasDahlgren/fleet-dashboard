import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import agent from '../agent-win/local-ai.js';
import adapter from '../hub/services/adapters/local-ai.mjs';
import { sanitizeServiceOutput, validateServiceConfig } from '../hub/services/schema.mjs';

const AT = '2026-12-30T20:00:00+00:00';
const health = (llm = {}, whisper = {}) => ({
  ok: true, whisper: { loaded: false, ...whisper },
  llm: { ready: true, model: 'Qwen3.5-9B', loaded: false, idleUnloadSec: 900, unloadsInSec: null, working: null, usedBy: [], ...llm },
});
const spec = validateServiceConfig({ id: 'local-ai', name: 'Local AI', machineId: 'pc', icon: 'sparkles', adapter: 'local-ai' });
const probe = async (localAi, over = {}) => sanitizeServiceOutput(await adapter.probe(spec, {
  machine: { id: 'pc', name: 'PC', online: true, wsl: { running: true }, gpu: { memUsedMiB: 6963, memTotalMiB: 8192 }, localAi, ...over },
}));
const shown = (svc) => [svc.running, svc.degraded, svc.statusText, svc.tag?.label];

test('PC agent keeps only what Fleet shows, and ignores anything that is not media-ai', () => {
  const { summarize } = agent;
  const summary = summarize(health({ usedBy: [{ app: 'Lumex', task: 'Reading titles', at: AT, file: 'secret.mkv' }, { app: 'x', at: 'never' }, null, 5], working: { app: 'Lumex', task: 'Reading titles', file: 'secret.mkv' } }));
  assert.deepEqual(summary.usedBy, [{ app: 'Lumex', task: 'Reading titles', at: AT }]);
  assert.deepEqual(summary.working, { app: 'Lumex', task: 'Reading titles' });
  assert.equal(JSON.stringify(summary).includes('secret'), false);
  const { usedBy, ...before } = health().llm;
  assert.equal(summarize({ ...health(), llm: before }).usedBy, null, 'an older media-ai');
  for (const other of [null, {}, [], 'x', { ok: true }, { ok: true, llm: {} }, { ok: false, llm: { ready: true } }]) assert.equal(summarize(other), null);
});

test('PC agent gets an answer from media-ai, or null in time', async (t) => {
  let reply = (res) => res.end(JSON.stringify(health()));
  const server = http.createServer((req, res) => reply(res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const read = () => agent.readLocalAi({ base: `http://127.0.0.1:${server.address().port}`, timeoutMs: 150 });
  assert.equal((await read()).model, 'Qwen3.5-9B');
  for (const bad of [(res) => res.end('nope'), (res) => res.writeHead(500).end(JSON.stringify(health())), (res) => res.end('x'.repeat(100_000)), (res) => res.write('{'), () => {}, (res) => res.destroy()]) {
    reply = bad;
    assert.equal(await read(), null);
  }
});

test('Local AI shows whether the model is idle, loaded or working, and for whom', async () => {
  const usedBy = [{ app: 'sync-repos', task: 'Commit drafts', at: AT }, { app: 'Lumex', task: 'Reading titles', at: AT }];
  const from = (llm, whisper) => probe(agent.summarize(health({ usedBy, ...llm }, whisper)));

  const idle = await from({});
  assert.deepEqual(shown(idle), [true, false, 'Idle', 'Idle']);
  assert.deepEqual(idle.facts, [{ label: 'Model', value: 'Qwen3.5 9B' }, { label: 'Last used', at: AT }]);
  assert.deepEqual(idle.usage, { label: 'GPU memory', value: '6.8 of 8 GB GPU memory', note: '1.2 GB free', pct: 85, tone: null });
  assert.deepEqual(idle.sections[0].rows.map((r) => [r.label, r.sub, r.at]), [['sync-repos', 'Commit drafts', AT], ['Lumex', 'Reading titles', AT]]);

  const loaded = await from({ loaded: true, unloadsInSec: 721 });
  assert.deepEqual(shown(loaded), [true, false, 'Loaded', 'Loaded']);
  assert.deepEqual(loaded.facts[1], { label: 'Unloads in', value: '12 min' });
  assert.equal((await from({ loaded: true, unloadsInSec: 0 })).facts[1].value, 'under 1 min');

  const working = await from({ loaded: true, unloadsInSec: 0, working: { app: 'Lumex', task: 'Fixing subtitles' } });
  assert.deepEqual(shown(working), [true, false, 'Working · Lumex', 'Working']);
  assert.deepEqual([working.tag.live, working.active, working.streaming], [true, true, false]);
  assert.deepEqual(working.facts.map((f) => f.label), ['Model']);
  assert.deepEqual(working.sections[0].rows.map((r) => [r.label, r.sub, r.value ?? r.at]), [['Lumex', 'Fixing subtitles', 'Now'], ['sync-repos', 'Commit drafts', AT]]);
  assert.equal((await from({ working: { app: 'Lumex', task: 'x' } })).statusText, 'Loading · Lumex');

  assert.deepEqual((await from({}, { loaded: true })).sections[1].rows.map((r) => r.value), ['Not loaded', 'Loaded']);
  const broken = await from({ ready: false, model: '' });
  assert.deepEqual([...shown(broken), broken.alert.tone], [false, true, 'Not ready', 'Not ready', 'warn']);
});

test('Free GPU memory shows only when something is loaded and the agent can do it', async () => {
  const actions = async (llm, whisper, agentVersion = 11) => (await probe(agent.summarize(health(llm, whisper)), { agentVersion })).actions;
  const unload = [{ action: 'service:local-ai:unload', label: 'Free GPU memory', confirm: false }];
  assert.deepEqual(await actions({ loaded: true }), unload);
  assert.deepEqual(await actions({}, { loaded: true }), unload);
  assert.deepEqual(await actions({}), []);
  assert.deepEqual(await actions({ loaded: true }, {}, 10), []);
});

test('unloading goes from the Hub through the agent to media-ai', async (t) => {
  let answer = [200, { unloaded: ['Qwen3.5-9B'] }];
  const seen = [];
  const server = http.createServer((req, res) => { seen.push([req.method, req.url, req.headers['x-client-name']]); res.writeHead(answer[0]).end(JSON.stringify(answer[1])); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const unload = () => agent.unloadLocalAi({ base: `http://127.0.0.1:${server.address().port}`, timeoutMs: 500 });
  assert.deepEqual(await unload(), { ok: true, unloaded: ['Qwen3.5-9B'] });
  assert.deepEqual(seen, [['POST', '/unload', 'Fleet']]);
  for (const [status, error] of [[409, /working right now/], [404, /Restart media-ai/], [503, /could not unload/]]) {
    answer = [status, { detail: 'x' }];
    const result = await unload();
    assert.equal(result.ok, false);
    assert.match(result.error, error);
  }

  const calls = [];
  const act = (op, reply) => adapter.action(spec, op, { machineCfg: { name: 'PC', agentUrl: 'http://pc:8787/' }, invalidateCache() {}, fetchJson: async (url, { method }) => { calls.push([method, url]); return reply; } });
  assert.deepEqual(await act('unload', { ok: true, status: 200, data: { ok: true, unloaded: ['Qwen3.5-9B'] } }), { status: 200, data: { ok: true, message: 'Qwen3.5 9B unloaded.' } });
  assert.deepEqual(calls, [['POST', 'http://pc:8787/api/local-ai/unload']]);
  assert.equal((await act('unload', { ok: true, status: 200, data: { ok: true, unloaded: [] } })).data.message, 'Nothing was loaded.');
  assert.deepEqual(await act('unload', { ok: false, status: 409, data: { error: 'busy' } }), { status: 409, data: { error: 'busy' } });
  assert.equal((await act('unload', { ok: false, status: 0 })).status, 502);
  assert.equal((await act('delete')).status, 400);
  assert.equal(calls.length, 4);
});

test('Local AI says why there is nothing to show', async () => {
  assert.deepEqual(shown(await probe(undefined, { online: false })), [false, false, 'Offline', undefined]);
  assert.deepEqual(shown(await probe(undefined)), [false, true, 'Status unknown', undefined]);
  assert.deepEqual(shown(await probe(null)), [false, false, 'Not running', undefined]);
  assert.deepEqual(shown(await probe(null, { wsl: { running: false } })), [false, false, 'WSL is off', undefined]);
  const old = await probe(agent.summarize({ ok: true, llm: { ready: true, model: 'Qwen3.5-9B', loaded: true } }), { gpu: {} });
  assert.deepEqual([old.statusText, old.usage, old.sections[0].emptyNote], ['Loaded', null, 'Restart media-ai in WSL to see which apps use it.']);
});

test('the example config does not assume Local AI', () => {
  const { services } = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.equal(services.some((s) => s.id === 'local-ai' || s.adapter === 'local-ai'), false);
});
