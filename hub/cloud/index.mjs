import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { sanitizeServiceOutput } from '../services/schema.mjs';
import railway from './railway.mjs';
import cloudflare from './cloudflare.mjs';

const PROVIDERS = { railway, cloudflare };
const REFRESH_MS = 60_000;
const STALE_MS = 5 * 60_000;
const API_TIMEOUT_MS = 10_000;
const CHECK_TIMEOUT_MS = 5000;
// One slow answer is not an outage.
const DOWN_AFTER_CHECKS = 2;

const STATE_TEXT = { running: 'Running', starting: 'Starting', sleeping: 'Sleeping', crashed: 'Crashed', off: 'Not deployed' };
const DEPLOY_ROW = { ok: { ok: true, value: 'Succeeded' }, deploying: { tone: 'warn', value: 'Deploying' }, failed: { tone: 'bad', value: 'Failed' } };

export function validateCloudConfig(raw) {
  if (raw === undefined || raw === null) return null;
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(raw)) throw new Error('config.cloud must be an object.');
  const { hidden = [], ...providers } = raw;
  if (!Array.isArray(hidden) || hidden.some((id) => typeof id !== 'string')) throw new Error('config.cloud.hidden must be a list of service ids.');
  for (const [id, options] of Object.entries(providers)) {
    if (!Object.hasOwn(PROVIDERS, id)) throw new Error(`Unknown cloud provider "${id}". Use ${Object.keys(PROVIDERS).join(' or ')}.`);
    if (!isObject(options)) throw new Error(`config.cloud.${id} must be an object.`);
    if ('token' in options) throw new Error(`Keep the ${id} token in Keychain, not in config.json.`);
  }
  for (const [script, source] of Object.entries(providers.cloudflare?.workers || {})) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(source?.repo) || !/^[\w.-]+\.ya?ml$/.test(source?.workflow)) {
      throw new Error(`config.cloud.cloudflare.workers.${script} needs a repo like "owner/name" and a workflow like "deploy.yml".`);
    }
  }
  return { hidden, providers };
}

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'app';

/** Ids come from names so they stay readable in links and `hidden`; same-named apps also get their project. */
export function withIds(provider, apps) {
  const count = (name) => apps.filter((a) => slug(a.name) === slug(name)).length;
  const used = new Set();
  return apps.map((app) => {
    let id = `${provider}-${slug(app.name)}`;
    if (count(app.name) > 1) id += `-${slug(app.group)}`;
    if (used.has(id)) id += `-${slug(app.key).slice(0, 8)}`;
    used.add(id);
    return { ...app, id };
  });
}

/* ---------- Outside world ---------- */
const exec = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: API_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

async function readToken(provider) {
  try {
    return (await exec('/usr/bin/security', ['find-generic-password', '-a', 'fleet-dashboard', '-s', `fleet-${provider}`, '-w'])).trim();
  } catch {
    throw new Error('No token in Keychain');
  }
}

async function fetchJson(url, { token, body }) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) throw new Error('Token not accepted');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Uses the GitHub CLI's own login. Without it the deploy result is left out. */
async function githubRun({ repo, workflow }) {
  try {
    return JSON.parse(await exec('gh', ['api', `repos/${repo}/actions/workflows/${workflow}/runs?per_page=1`])).workflow_runs?.[0] || null;
  } catch (err) {
    console.error(`[cloud] Could not read ${repo} deploys: ${err.message.split('\n')[0]}`);
    return null;
  }
}

/** Any answer from the app itself counts, including a login page or a 404. */
export async function checkSite(url, fetchImpl = fetch) {
  const started = performance.now();
  try {
    const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    await res.body?.cancel();
    const ms = Math.round(performance.now() - started);
    // Railway's own page for an address without an app behind it.
    if (res.headers.get('x-railway-fallback') === 'true') return { ok: false, text: 'No app answering' };
    return res.status < 500 ? { ok: true, text: `${ms} ms` } : { ok: false, text: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, text: err?.name === 'TimeoutError' ? 'Timed out' : 'No answer' };
  }
}

/* ---------- What clients see ---------- */
const crashedPart = (app) => app.parts.find((p) => p.state === 'crashed');
const isDown = (app) => app.state === 'crashed' || app.site?.ok === false || (app.state === 'running' && Boolean(crashedPart(app)));

const size = (mb) => (mb < 1000 ? `${Math.round(mb)} MB` : `${Number((mb / 1000).toFixed(1))} GB`);
const diskText = (disk) => disk && `${size(disk.usedMB)} of ${size(disk.totalMB)} used`;
const isFull = (disk) => Boolean(disk) && disk.usedMB / disk.totalMB >= 0.9;

export function cloudService(app, provider, { stale = false } = {}) {
  const { state, site, deploy, parts, disk, buckets = [] } = app;
  const up = state === 'running' || state === 'sleeping';
  const deployFailed = deploy?.result === 'failed';
  const partDown = up && crashedPart(app);
  const statusText = stale ? 'Status unknown'
    : up && site?.ok === false ? 'Not responding'
    : deploy?.result === 'deploying' ? 'Deploying'
    : partDown ? `${partDown.name} crashed`
    : deployFailed ? (up ? `${STATE_TEXT[state]} · Deploy failed` : 'Deploy failed')
    : STATE_TEXT[state];
  const link = (label, url) => url && { kind: 'action', label, buttonLabel: 'Open', url };
  return sanitizeServiceOutput({
    id: app.id,
    name: app.name,
    icon: app.url ? 'globe' : 'server',
    machineId: 'cloud',
    machineName: provider.name,
    running: !stale && up && site?.ok !== false,
    // An app nobody deployed is off, not broken.
    degraded: stale || state === 'crashed' || state === 'starting' || site?.ok === false || Boolean(partDown) || (up && deployFailed),
    statusText,
    url: app.url,
    sections: [
      {
        id: 'cloud-deploy',
        title: 'Latest deploy',
        column: 1,
        rows: deploy ? [
          { kind: 'status', label: 'Result', ...DEPLOY_ROW[deploy.result] },
          { kind: 'time', label: 'Deployed', at: deploy.at },
          deploy.commit && { kind: 'kv', label: 'Commit', value: deploy.commit.slice(0, 7), sub: deploy.message },
        ].filter(Boolean) : [],
        emptyNote: 'Nothing is deployed.',
      },
      {
        id: 'cloud-status',
        title: 'Status',
        column: 1,
        rows: [
          { kind: 'status', label: 'App', ok: up, value: STATE_TEXT[state], ...(state === 'crashed' && { tone: 'bad' }) },
          site && { kind: 'status', label: 'Website', ok: site.ok, value: site.text, ...(!site.ok && { tone: 'bad' }) },
        ].filter(Boolean),
      },
      {
        id: 'cloud-attached',
        title: 'Attached',
        column: 1,
        rows: [
          ...parts.map((p) => ({
            kind: 'status', label: p.name, ok: p.state === 'running', value: STATE_TEXT[p.state],
            sub: [p.version && `Version ${p.version}`, diskText(p.disk)].filter(Boolean).join(' · '),
            ...(p.state === 'crashed' ? { tone: 'bad' } : p.state === 'running' && isFull(p.disk) && { tone: 'warn', value: 'Almost full' }),
          })),
          disk && { kind: 'kv', label: 'Disk', value: diskText(disk), mono: false, ...(isFull(disk) && { tone: 'warn' }) },
          ...buckets.map((b) => ({ kind: 'kv', label: b.name, sub: `Bucket · ${b.files.toLocaleString('en')} files`, value: size(b.usedMB), mono: false })),
        ].filter(Boolean),
      },
      {
        id: 'cloud-links',
        title: 'Links',
        column: 2,
        rows: [link(provider.name, app.dashboardUrl), link(deploy?.url?.includes('/actions/') ? 'GitHub Actions' : 'Commit on GitHub', deploy?.url)].filter(Boolean),
      },
    ],
  });
}

/* ---------- Alerts ---------- */
/** Compares an app with what was last known. Problems that were there from the start are not news. */
export function cloudAlerts(app, known) {
  const failedId = app.deploy?.result === 'failed' ? app.deploy.id : null;
  const down = isDown(app);
  if (!known) return { next: { failedId, down, misses: 0 }, messages: [] };
  const messages = [];
  if (failedId && failedId !== known.failedId) messages.push({ title: `${app.name}: deploy failed`, body: app.deploy.message || 'Open Fleet for details.' });
  const next = { ...known, failedId: failedId || known.failedId };
  // A crash loop passes through here on every restart, so wait for the outcome.
  if (app.state === 'starting') return { next, messages };
  const misses = down ? known.misses + 1 : 0;
  // Taking an app offline yourself ends an outage without it being back up.
  const nextDown = known.down ? down : misses >= DOWN_AFTER_CHECKS;
  if (nextDown && !known.down) messages.push({ title: `${app.name} is down`, body: app.state === 'crashed' ? 'The app crashed.' : app.site?.ok === false ? `The website is not responding (${app.site.text}).` : `${crashedPart(app).name} crashed.` });
  if (known.down && !down && app.state !== 'off') messages.push({ title: `${app.name} is back up`, body: 'It is responding again.' });
  return { next: { ...next, down: nextDown, misses }, messages };
}

/* ---------- Poller ---------- */
/** Refreshes in the background, so a slow provider never holds up /api/fleet. */
export function createCloud({ config, dataDir, notify = async () => {}, providers = PROVIDERS, now = Date.now, deps = {} }) {
  const settings = validateCloudConfig(config);
  const io = { readToken, fetchJson, githubRun, checkSite, ...deps };
  const alertsPath = path.join(dataDir, 'cloud-alerts.json');
  const results = new Map(); // provider id -> { apps, at, error }
  let known = {};
  try {
    known = JSON.parse(fs.readFileSync(alertsPath, 'utf8')) || {};
  } catch {
    // first run
  }

  function saveKnown(next) {
    if (JSON.stringify(next) === JSON.stringify(known)) return;
    known = next;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${alertsPath}.tmp`, JSON.stringify(known), { mode: 0o600 });
    fs.renameSync(`${alertsPath}.tmp`, alertsPath);
  }

  async function refreshProvider(id) {
    const last = results.get(id);
    try {
      const token = await io.readToken(id);
      const loaded = await providers[id].load({ token, options: settings.providers[id], fetchJson: io.fetchJson, githubRun: io.githubRun });
      const apps = await Promise.all(withIds(id, loaded)
        .filter((app) => !settings.hidden.includes(app.id))
        .map(async (app) => ({ ...app, site: app.checkUrl && app.state === 'running' ? await io.checkSite(app.checkUrl) : null })));
      results.set(id, { apps, at: now(), error: null });
      return apps;
    } catch (err) {
      const error = err?.name === 'TimeoutError' || err?.message === 'fetch failed' ? 'Not answering' : String(err?.message || err);
      if (last?.error !== error) console.error(`[cloud] ${providers[id].name}: ${error}`);
      results.set(id, { apps: last?.apps || null, at: last?.at || 0, error });
      // Most likely the Hub itself is offline, so say nothing about the apps.
      return [];
    }
  }

  let inFlight = null;
  function refresh() {
    inFlight ||= (async () => {
      const apps = (await Promise.all(Object.keys(settings.providers).map(refreshProvider))).flat();
      const next = { ...known };
      const messages = [];
      for (const app of apps) {
        const result = cloudAlerts(app, known[app.id]);
        next[app.id] = result.next;
        messages.push(...result.messages.map((m) => ({ ...m, url: `/#/service/${app.id}`, tag: app.id })));
      }
      saveKnown(next);
      for (const message of messages) await notify(message);
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  const isOff = (svc) => !svc.running && !svc.degraded;

  function services() {
    if (!settings) return [];
    return Object.keys(settings.providers).flatMap((id) => {
      const provider = providers[id];
      const result = results.get(id);
      if (!result) return [];
      if (!result.apps) {
        return [sanitizeServiceOutput({
          id, name: provider.name, icon: 'globe', machineId: 'cloud', machineName: 'Cloud', degraded: true, statusText: result.error,
          sections: [{ id: 'error', title: 'Status', rows: [], emptyNote: `Fleet can't read your ${provider.name} apps: ${result.error}. The README explains how to set up the token.` }],
        })];
      }
      const stale = Boolean(result.error) && now() - result.at > STALE_MS;
      return result.apps.map((app) => cloudService(app, provider, { stale }))
        .sort((a, b) => isOff(a) - isOff(b) || a.name.localeCompare(b.name));
    });
  }

  return {
    services,
    refresh,
    start() {
      if (!settings) return;
      const tick = () => refresh().catch((err) => console.error('[cloud] Refresh failed:', err.message));
      void tick();
      setInterval(tick, REFRESH_MS).unref();
    },
  };
}
