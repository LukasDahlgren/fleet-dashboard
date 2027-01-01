import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { UPDATE_APP_RE, sanitizeServiceOutput, validateIcon, validateParentId } from '../services/schema.mjs';
import { createLauncher, launchMode } from './launch.mjs';
import railway from './railway.mjs';
import cloudflare from './cloudflare.mjs';
import gdrive from './gdrive.mjs';

const PROVIDERS = { railway, cloudflare, gdrive };
const REFRESH_MS = 60_000;
const STALE_MS = 5 * 60_000;
const REMOVE_TIMEOUT_MS = 2 * 60_000;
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
  const { hidden = [], icons = {}, updateApps = {}, parents = {}, ...providers } = raw;
  if (!Array.isArray(hidden) || hidden.some((id) => typeof id !== 'string')) throw new Error('config.cloud.hidden must be a list of service ids.');
  if (!isObject(icons)) throw new Error('config.cloud.icons must be an object of service ids and icons.');
  Object.values(icons).forEach(validateIcon);
  if (!isObject(updateApps) || Object.values(updateApps).some((app) => !UPDATE_APP_RE.test(app))) throw new Error('config.cloud.updateApps must be an object of service ids and apps in `update-app --list`.');
  if (!isObject(parents)) throw new Error('config.cloud.parents must be an object of service ids and parent service ids.');
  const cleanParents = {};
  for (const [childId, parentId] of Object.entries(parents)) {
    const clean = validateParentId(parentId, `config.cloud.parents.${childId}`);
    if (clean === childId) throw new Error(`config.cloud.parents.${childId} cannot be its own parent.`);
    cleanParents[childId] = clean;
  }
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
  if (providers.gdrive && !/^\w[\w .-]*$/.test(providers.gdrive.remote ?? '')) throw new Error('config.cloud.gdrive.remote must be the name of an rclone remote, like "gdrive".');
  return { hidden, icons, updateApps, parents: cleanParents, providers };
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

async function fetchJson(url, { token, body, timeoutMs = API_TIMEOUT_MS }) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401 || res.status === 403) {
    throw Object.assign(new Error('Token not accepted'), { authError: true, status: res.status });
  }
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

async function rcloneAbout(remote) {
  try {
    return JSON.parse(await exec('rclone', ['about', `${remote}:`, '--json']));
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('rclone is not installed');
    if (err.killed) throw new Error('Not answering');
    if (/didn't find section/.test(err.message)) throw new Error(`No rclone remote named ${remote}`);
    if (/invalid_grant|token expired|empty token/i.test(err.message)) throw new Error('rclone needs a new login');
    throw new Error('rclone could not read it');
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

function cloudAlert(app, provider, { stale, up, partDown }) {
  const { state, site, deploy } = app;
  const link = app.dashboardUrl && { label: `View on ${provider.name}`, url: app.dashboardUrl };
  if (stale) return { tone: 'warn', title: 'Status unknown', text: `Fleet can't read ${provider.name} right now, so this may be out of date.`, link };
  if (state === 'crashed') return { title: 'The app crashed', link };
  if (up && site?.ok === false) return { title: 'The website is not responding', text: site.text, link };
  if (partDown) return { title: `${partDown.name} crashed`, text: `${app.name} may not work without it.`, link };
  if (deploy?.result !== 'failed') return null;
  return {
    title: 'The last deploy failed',
    status: 'Deploy failed',
    text: !up ? 'Nothing is running.' : site?.ok ? `The previous version is still running and answers in ${site.text}.` : 'The previous version is still running.',
    link: deploy.url?.includes('/actions/') ? { label: 'View on GitHub', url: deploy.url } : link,
  };
}

export function cloudService(app, provider, { stale = false, icon } = {}) {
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
  const disks = [disk, ...parts.map((p) => p.disk)].filter(Boolean);
  const storage = [...disks, ...buckets];
  return sanitizeServiceOutput({
    id: app.id,
    name: app.name,
    icon: icon || (app.url ? 'globe' : 'server'),
    machineId: 'cloud',
    machineName: provider.name,
    running: !stale && up && site?.ok !== false,
    // An app nobody deployed is off, not broken.
    degraded: stale || state === 'crashed' || state === 'starting' || site?.ok === false || Boolean(partDown) || (up && deployFailed),
    statusText,
    url: app.url,
    link: { label: provider.name, url: app.dashboardUrl },
    alert: cloudAlert(app, provider, { stale, up, partDown }),
    facts: [
      site && { label: 'Response', value: site.text, ...(!site.ok && { tone: 'bad' }) },
      deploy && { label: 'Last deploy', at: deploy.at },
      storage.length > 0 && { label: 'Storage', value: size(storage.reduce((sum, s) => sum + s.usedMB, 0)), ...(disks.some(isFull) && { tone: 'warn' }) },
    ].filter(Boolean),
    sections: [
      {
        id: 'cloud-parts',
        title: 'Runs on',
        rows: [
          { kind: 'status', label: provider.name, icon: provider.id, sub: 'Hosts the app', ok: up, value: STATE_TEXT[state], ...(state === 'crashed' && { tone: 'bad' }) },
          deploy && (deploy.commit || deploy.message) && {
            label: deploy.url?.includes('/actions/') ? 'GitHub Actions' : deploy.url ? 'GitHub' : 'Latest deploy',
            icon: deploy.url ? 'github' : provider.id,
            sub: deploy.message,
            url: deploy.url,
            ...(deploy.result === 'ok' && deploy.commit ? { kind: 'kv', value: deploy.commit.slice(0, 7) } : { kind: 'status', ...DEPLOY_ROW[deploy.result] }),
          },
          ...parts.map((p) => ({
            kind: 'status', label: p.name, icon: p.icon, ok: p.state === 'running', value: STATE_TEXT[p.state],
            sub: [p.version && `Version ${p.version}`, diskText(p.disk)].filter(Boolean).join(' · '),
            ...(p.state === 'crashed' ? { tone: 'bad' } : p.state === 'running' && isFull(p.disk) && { tone: 'warn', value: 'Almost full' }),
          })),
          disk && { kind: 'kv', label: 'Disk', icon: 'disk', sub: `${size(disk.totalMB)} in total`, value: size(disk.usedMB), mono: false, ...(isFull(disk) && { tone: 'warn' }) },
          ...buckets.map((b) => ({ kind: 'kv', label: b.name, icon: 'bucket', sub: `Bucket · ${b.files.toLocaleString('en')} files`, value: size(b.usedMB), mono: false })),
        ].filter(Boolean),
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
export function createCloud({ config, dataDir, notify = async () => {}, onUpdate = () => {}, providers = PROVIDERS, now = Date.now, deps = {} }) {
  const settings = validateCloudConfig(config);
  const io = { readToken, fetchJson, githubRun, rcloneAbout, checkSite, ...deps };
  const alertsPath = path.join(dataDir, 'cloud-alerts.json');
  const results = new Map(); // provider id -> { apps, at, error }
  const tokenCache = new Map(); // provider id -> token string
  const inFlightProvider = new Map(); // provider id -> Promise<apps>
  let viewGen = 0;
  let servicesMemo = { key: null, value: null };
  let projectsMemo = { key: null, value: null };
  const bumpGen = () => {
    viewGen += 1;
    onUpdate();
  };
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

  async function getToken(id, { forceRefresh = false } = {}) {
    if (!forceRefresh && tokenCache.has(id)) return tokenCache.get(id);
    const token = await io.readToken(id);
    tokenCache.set(id, token);
    return token;
  }

  const isAuthError = (err) => Boolean(err?.authError || err?.status === 401 || err?.status === 403 || err?.message === 'Token not accepted');

  async function withCachedToken(id, fn) {
    if (providers[id].needsToken === false) return fn(null);
    const token = await getToken(id);
    try {
      return await fn(token);
    } catch (err) {
      if (!isAuthError(err)) throw err;
      tokenCache.delete(id);
      const freshToken = await getToken(id, { forceRefresh: true });
      return fn(freshToken);
    }
  }

  async function refreshProvider(id) {
    if (inFlightProvider.has(id)) return inFlightProvider.get(id);
    const job = (async () => {
      const last = results.get(id);
      try {
        const loaded = await withCachedToken(id, (token) => providers[id].load({
          token, options: settings.providers[id], fetchJson: io.fetchJson, githubRun: io.githubRun, rcloneAbout: io.rcloneAbout,
        }));
        const apps = await Promise.all(withIds(id, loaded).map(async (app) => {
          const hidden = settings.hidden.includes(app.id);
          return { ...app, hidden, site: !hidden && app.checkUrl && app.state === 'running' ? await io.checkSite(app.checkUrl) : null };
        }));
        results.set(id, { apps, at: now(), error: null });
        bumpGen();
        return apps.filter((app) => !app.hidden);
      } catch (err) {
        const error = err?.name === 'TimeoutError' || err?.message === 'fetch failed' ? 'Not answering' : String(err?.message || err);
        if (last?.error !== error) console.error(`[cloud] ${providers[id].name}: ${error}`);
        results.set(id, { apps: last?.apps || null, at: last?.at || 0, error });
        bumpGen();
        // Most likely the Hub itself is offline, so say nothing about the apps.
        return [];
      }
    })().finally(() => {
      if (inFlightProvider.get(id) === job) inFlightProvider.delete(id);
    });
    inFlightProvider.set(id, job);
    return job;
  }

  let inFlight = null;
  function refresh({ force = true } = {}) {
    if (!settings) return Promise.resolve();
    const shouldRefresh = (id) => {
      if (force) return true;
      const last = results.get(id);
      if (!last || last.error) return true;
      const ttl = providers[id]?.refreshMs || REFRESH_MS;
      return now() - last.at >= ttl;
    };
    const dueIds = Object.keys(settings.providers).filter(shouldRefresh);
    if (!dueIds.length) return inFlight || Promise.resolve();
    if (!force && inFlight) return inFlight;
    const run = (async () => {
      const apps = (await Promise.all(dueIds.map(refreshProvider))).flat();
      const next = { ...known };
      const messages = [];
      for (const app of apps) {
        const result = cloudAlerts(app, known[app.id]);
        next[app.id] = result.next;
        messages.push(...result.messages.map((m) => ({ ...m, url: `/#/service/${app.id}`, tag: app.id })));
      }
      saveKnown(next);
      for (const message of messages) await notify(message);
    })().finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  }

  const isOff = (svc) => !svc.running && !svc.degraded;

  const removing = new Map(); // app id -> ids of the deployments being removed
  // Only apps kept out of Services. The ones you watch are meant to stay up.
  const canRemove = (app, provider) => Boolean(provider.remove && app.hidden && app.activeIds?.length);

  function appView(app, provider, stale) {
    const options = { stale, icon: settings.icons[app.id] };
    const parentId = settings.parents[app.id];
    const attachParent = (svc) => (parentId && parentId !== svc.id ? { ...svc, parentId } : svc);
    if (provider.service) return attachParent(provider.service(app, options));
    const updateApp = settings.updateApps[app.id];
    const view = attachParent({ ...cloudService(app, provider, options), ...(updateApp ? { updateApp } : {}), group: app.group || null, launch: stale ? null : launchMode(app, provider), launching: null, removable: !stale && canRemove(app, provider) });
    if (removing.has(app.id)) return { ...view, running: false, degraded: true, alert: null, statusText: 'Going offline', launch: null, removable: false, removing: true };
    const activity = launcher.activity(app.id);
    if (activity?.phase === 'starting') return { ...view, running: false, degraded: true, alert: null, statusText: activity.step, launching: activity.step, removable: false };
    // Old news once the app is up, or on its way up some other way.
    if (activity?.phase !== 'failed' || !['deploy', 'wake'].includes(view.launch)) return view;
    return { ...view, statusText: 'Launch failed', alert: { tone: 'bad', title: 'The launch failed', text: activity.error, link: { label: `View on ${provider.name}`, url: app.dashboardUrl } } };
  }

  function list(ids, keep = () => true) {
    return ids.flatMap((id) => {
      const provider = providers[id];
      const result = results.get(id);
      if (!result) return [];
      if (!result.apps) {
        return [sanitizeServiceOutput({
          id, name: provider.name, icon: 'globe', machineId: 'cloud', machineName: 'Cloud', degraded: true, statusText: result.error,
          sections: [{ id: 'error', title: 'Status', rows: [], emptyNote: `Fleet can't read ${provider.name}: ${result.error}. The README explains how to set it up.` }],
        })];
      }
      const stale = Boolean(result.error) && now() - result.at > STALE_MS;
      return result.apps.filter(keep).map((app) => appView(app, provider, stale))
        .sort((a, b) => isOff(a) - isOff(b) || a.name.localeCompare(b.name));
    });
  }

  async function findApp(appId) {
    const id = Object.keys(settings?.providers || {}).find((p) => results.get(p)?.apps?.some((app) => app.id === appId));
    if (!id) return null;
    // What we know can be a minute old, which is enough to deploy something that is already up.
    await refreshProvider(id);
    const { apps, error } = results.get(id);
    if (error) throw new Error(`Fleet can't read ${providers[id].name}: ${error}`);
    const app = apps.find((a) => a.id === appId);
    return app ? { app, provider: providers[id] } : null;
  }

  const launcher = createLauncher({
    find: findApp, readToken: (id) => getToken(id), fetchJson: io.fetchJson, checkSite: io.checkSite, now, ...(deps.checkEveryMs && { checkEveryMs: deps.checkEveryMs }),
    onStateChange: bumpGen,
    onDone: () => refresh().catch((err) => console.error('[cloud] Refresh failed:', err.message)),
  });

  /** Returns once Railway has accepted it; lists show "Going offline" until it's gone. false for an unknown app. */
  async function remove(appId) {
    if (removing.has(appId)) return true;
    const found = await findApp(appId);
    if (!found) return false;
    const { app, provider } = found;
    if (!app.hidden) throw new Error(`${app.name} is one of your watched services, so Fleet won't take it offline.`);
    if (!canRemove(app, provider)) throw new Error('Nothing is deployed.');
    if (launcher.activity(appId)?.phase === 'starting') throw new Error(`${app.name} is still starting.`);
    removing.set(appId, app.activeIds);
    bumpGen();
    try {
      await withCachedToken(provider.id, (token) => provider.remove({ token, app, fetchJson: io.fetchJson }));
    } catch (err) {
      // Railway often finishes the job after a timeout, so look at what happens instead of calling it failed.
      if (err?.name !== 'TimeoutError') {
        removing.delete(appId);
        bumpGen();
        throw err;
      }
    }
    void (async () => {
      const deadline = now() + REMOVE_TIMEOUT_MS;
      const isLeft = () => results.get(provider.id).apps?.find((a) => a.id === appId)?.activeIds?.some((id) => app.activeIds.includes(id));
      do {
        await refreshProvider(provider.id);
        if (!isLeft()) break;
        await new Promise((resolve) => { setTimeout(resolve, deps.checkEveryMs || 3000).unref(); });
      } while (now() < deadline);
    })().catch((err) => console.error('[cloud] Refresh failed:', err.message)).finally(() => {
      removing.delete(appId);
      bumpGen();
    });
    return true;
  }

  const enabled = () => Object.keys(settings?.providers || {});

  function memoKey(ids) {
    let staleBits = '';
    for (const id of ids) {
      const r = results.get(id);
      if (r?.error) staleBits += now() - r.at > STALE_MS ? '1' : '0';
    }
    return `${viewGen}|${staleBits}`;
  }

  let pollTimer = null;

  return {
    /** Apps to keep an eye on: everything except `hidden`. */
    services() {
      const ids = enabled();
      const key = memoKey(ids);
      if (servicesMemo.key === key) return servicesMemo.value;
      const value = list(ids, (app) => !app.hidden);
      servicesMemo = { key, value };
      return value;
    },
    /** Every app, hidden ones too. Accounts like Google Drive aren't projects. */
    projects() {
      const ids = enabled().filter((id) => !providers[id].service);
      const key = memoKey(ids);
      if (projectsMemo.key === key) return projectsMemo.value;
      const value = list(ids);
      projectsMemo = { key, value };
      return value;
    },
    async launch(id, options) {
      if (removing.has(id)) throw new Error('It is still going offline. Try again in a moment.');
      return launcher.launch(id, options);
    },
    remove,
    launchStatus: launcher.status,
    refresh,
    start() {
      if (!settings || pollTimer) return;
      const tick = () => refresh({ force: false }).catch((err) => console.error('[cloud] Refresh failed:', err.message));
      void tick();
      pollTimer = setInterval(tick, REFRESH_MS);
      pollTimer.unref();
    },
    stop() {
      if (!pollTimer) return;
      clearInterval(pollTimer);
      pollTimer = null;
    },
  };
}
