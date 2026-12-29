// Updates apps with `update-app` from the root repo, for the Updates page and each service's page.
//
// `update-app` keeps the list of apps and does the work. The Hub only starts what is on that list, so nothing a page
// sends ends up in a command. An update can restart this Hub, so it runs in its own process group, which launchd leaves
// alone, and what it is doing is in files that the next Hub reads.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO_RE, draftLink } from './t3.mjs';

const exec = promisify(execFile);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HASH_RE = /^[0-9a-f]{40}$/;
// As in T3Link.swift: only a draft, never pairing or another link.
const DRAFT_RE = /^t3code:\/\/new\?repo=[A-Za-z0-9.\-_%]+&prompt=[^&#\s]+$/;
const LIST_MS = 60_000;
const SOURCES_MS = 60_000;
const LONGEST_MS = 30 * 60_000;
const MAX_LOG = 1024 * 1024;

const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0);
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** The line that says what went wrong: the first compiler error, or else the last line. */
export function failureLine(log) {
  const lines = log.split('\n').map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /\berror:/.test(line)) || lines.at(-1) || 'No output.').slice(0, 200);
}

/** A T3 Code draft that commits the app's work. T3 Code's own commit button can't be reached from outside it. */
function commitLink(app) {
  if (!REPO_RE.test(app?.repo || '')) return null;
  return draftLink(app.repo, `Commit the uncommitted work in this repo. It is in the main checkout, ${text(app.checkout, 120) || 'on the machine I work on'}, not in a new worktree.\n\n`
    + 'Read the changes first and split unrelated work into separate commits. Show me the commit messages and which files go where before you commit. '
    + "Leave out secrets and anything that looks unfinished, and tell me about it. Don't push until I say so.");
}

/** A T3 Code draft that gives a service without one its own update button. `root` is the repository with `update-app`. */
export function setupLink(root, svc) {
  if (!root) return null;
  const setting = svc.machineId === 'cloud' ? `"updateApps": { "${svc.id}": "<app>" } under "cloud"` : `"updateApp": "<app>" on the service "${svc.id}"`;
  return draftLink(root, `Make it possible to update ${svc.name} from Fleet. It runs on ${svc.machineName || svc.machineId}${svc.url ? ` at ${svc.url}` : ''}.\n\n`
    + 'Fleet starts updates with scripts/update-app in this repo. Find the project and how it is built and deployed today. Then add it to APPS there: a function that installs the latest version, '
    + 'and its name, needs, about, repo and checkout. Reuse latest_source.py if the project is worked on on more than one machine, and make sure a failed update leaves the old version running.\n\n'
    + `Then set ${setting} in config.json on the Hub's Mac (docs/SERVICE_ONBOARDING.md in fleet-dashboard). `
    + 'Tell me your plan and ask what you need to know first. Test without installing or deploying anything until I say so.');
}

/** The apps in `update-app --list --json`, without what the page couldn't use. */
export function cleanApps(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((app) => {
    const targets = (Array.isArray(app?.targets) ? app.targets : []).filter((t) => ID_RE.test(t?.id)).map((t) => ({
      id: t.id,
      name: text(t.name, 40) || t.id,
      about: text(t.about, 240) || null,
      needs: (Array.isArray(t.needs) ? t.needs : []).filter((id) => ID_RE.test(id)),
      steps: Object.entries(t.steps || {}).filter(([match, name]) => match && text(name, 40)).map(([match, name]) => [match, text(name, 40)]),
    }));
    return ID_RE.test(app?.id) && targets.length ? { id: app.id, name: text(app.name, 60) || app.id, check: app.check === true, sources: app.sources === true, status: app.status === true, noLaunch: app.noLaunch === true, parallel: app.parallel === true, commitUrl: commitLink(app), targets } : null;
  }).filter(Boolean);
}

/** The versions in `update-app <app> --sources --json` (or `--status --json`). */
export function cleanSources(raw) {
  return (Array.isArray(raw) ? raw : []).filter((s) => ID_RE.test(s?.id)).slice(0, 30).map((s) => ({
    id: s.id,
    name: text(s.name, 100) || s.id,
    where: ['github', 'air', 'latest'].includes(s.where) ? s.where : 'pc',
    commit: text(s.commit, 40) || null,
    committedAt: Number.isNaN(Date.parse(s.committedAt)) ? null : s.committedAt,
    ahead: count(s.ahead),
    behind: count(s.behind),
    dirty: count(s.dirty),
    targets: (Array.isArray(s.targets) ? s.targets : []).filter((id) => ID_RE.test(id)),
    installed: (Array.isArray(s.installed) ? s.installed : []).filter((id) => ID_RE.test(id)),
    tree: HASH_RE.test(s.tree || '') ? s.tree : null,
  }));
}

/** Which version each target currently has, from `update-app <app> --status --json`. */
export function cleanInstalled(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [target, info] of Object.entries(raw)) {
    if (!ID_RE.test(target) || !info || typeof info !== 'object') continue;
    if (!['known', 'unknown', 'none', 'away'].includes(info.state)) continue;
    const name = text(info.name, 100);
    const commit = text(info.commit, 40);
    const dirty = count(info.dirty);
    const at = Number.isNaN(Date.parse(info.at)) ? null : info.at;
    out[target] = { state: info.state, ...(name ? { name } : {}), ...(commit ? { commit } : {}), ...(dirty ? { dirty } : {}), ...(at ? { at } : {}) };
  }
  return out;
}

/** A line of the log without what npm and temporary folders add to it. */
export const shortLine = (line) => line.replace(/^npm notice run /, '').replace(/(?:\/private)?\/tmp\/[\w.-]+\//g, '').trim().slice(0, 160);

/** What the update is doing: the last of its steps that the log mentions. */
export function currentStep(log, steps = []) {
  let last = { at: -1, name: null };
  for (const [match, name] of steps) {
    const at = log.lastIndexOf(match);
    if (at > last.at) last = { at, name };
  }
  return last.name;
}

function cleanResult(raw) {
  const version = text(raw?.version?.name, 100);
  const trees = raw?.trees && typeof raw.trees === 'object' && !Array.isArray(raw.trees)
    ? Object.fromEntries(Object.entries(raw.trees).filter(([k, v]) => ID_RE.test(k) && HASH_RE.test(v || '')))
    : null;
  return {
    ok: raw?.ok === true,
    ...(raw?.current === true ? { current: true } : {}), // a check found nothing newer
    ...(raw?.already === true ? { already: true } : {}), // --if-needed skipped an install
    ...(HASH_RE.test(raw?.installed || '') ? { installed: raw.installed } : {}),
    ...(trees && Object.keys(trees).length ? { trees } : {}),
    ...(version ? { version: { name: version, github: raw.version.id === 'github', dirty: count(raw.version.dirty) } } : {}),
    summary: text(raw?.summary, 300),
    error: text(raw?.error, 1000) || null,
    link: DRAFT_RE.test(raw?.link || '') ? raw.link : null,
  };
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}
function readLog(file) {
  try { return fs.readFileSync(file, 'utf8').slice(-MAX_LOG); } catch { return ''; }
}
function logTail(log) {
  return log.slice(-6000).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[^\P{Cc}\n]/gu, '').split('\n').filter((line) => line.trim()).slice(-14).join('\n');
}

export function createUpdates({ command, dir }) {
  let listed = { at: 0, apps: [] };
  const checks = new Map(); // app id -> the check that is running
  const sourced = new Map(); // app id -> { at, list, busy }
  const starting = new Set(); // `app.target`, until its job file is there
  const files = (app, target) => {
    const base = path.join(dir, `${app}.${target}`);
    return { job: `${base}.job.json`, result: `${base}.result.json`, log: `${base}.log`, installed: `${base}.installed.json` };
  };

  async function apps() {
    if (Date.now() - listed.at < LIST_MS) return listed.apps;
    let found = [];
    try {
      if (fs.existsSync(command)) found = cleanApps(JSON.parse((await exec(command, ['--list', '--json'], { timeout: 10_000 })).stdout));
    } catch (err) {
      console.error(`[updates] Could not list the apps: ${err.message}`);
    }
    listed = { at: Date.now(), apps: found };
    return found;
  }

  function job(app, target, steps) {
    const file = files(app, target);
    if (starting.has(`${app}.${target}`)) return { app, target, startedAt: new Date().toISOString(), elapsedMs: 0, running: true, step: null, line: '', log: '' };
    const started = readJson(file.job);
    if (!started) return null;
    const result = readJson(file.result);
    const base = { app, target, startedAt: started.startedAt };
    const installed = readJson(file.installed); // what was there before this update
    const full = result?.ok ? '' : readLog(file.log);
    if (result) {
      const done = { ...base, running: false, finishedAt: fs.statSync(file.result).mtime.toISOString(), ...cleanResult(result) };
      return result.ok ? done : { ...done, installed, step: currentStep(full, steps), log: logTail(full) };
    }
    const log = logTail(full);
    if (Date.now() - Date.parse(started.startedAt) < LONGEST_MS && isAlive(started.pid)) {
      return { ...base, elapsedMs: Date.now() - Date.parse(started.startedAt), running: true, installed, step: currentStep(full, steps), line: shortLine(log.split('\n').at(-1)), log };
    }
    return { ...base, running: false, finishedAt: null, ok: false, summary: '', error: failureLine(log), link: null, installed, step: currentStep(full, steps), log };
  }

  /** Keeps which version a finished update installed, before the next one replaces its result. */
  function keepInstalled(file) {
    const result = readJson(file.result);
    if (!result?.ok) return;
    const { version = null } = cleanResult(result);
    fs.writeFileSync(file.installed, JSON.stringify({ version, at: fs.statSync(file.result).mtime.toISOString() }));
  }

  const jobs = (list) => list.flatMap((app) => app.targets.map((target) => job(app.id, target.id, target.steps))).filter(Boolean);
  const find = async (id, targetId) => {
    const app = (await apps()).find((a) => a.id === id);
    return app && (targetId === undefined || app.targets.some((t) => t.id === targetId)) ? app : null;
  };

  /** The versions of an app that can be installed right now, plus installed status when supported, or null when there is no choice. */
  async function sourcesWithStatus(id, { fresh = false } = {}) {
    const app = await find(id);
    if (!app?.sources) return null;
    const known = sourced.get(id);
    if (known?.busy) return known.busy;
    if (!fresh && known && Date.now() - known.at < SOURCES_MS) return known.data;
    const flag = app.status ? '--status' : '--sources';
    const busy = exec(command, [id, flag, '--json'], { timeout: 60_000 })
      .then(({ stdout }) => {
        const parsed = JSON.parse(stdout);
        return app.status && parsed && !Array.isArray(parsed)
          ? { sources: cleanSources(parsed.sources), installed: cleanInstalled(parsed.installed) }
          : { sources: cleanSources(parsed), installed: {} };
      })
      .then((data) => { sourced.set(id, { at: Date.now(), data }); return data; })
      .catch((err) => { sourced.delete(id); throw new Error(`Could not list the versions: ${text(err.stderr, 200) || err.message}`); });
    sourced.set(id, { busy });
    return busy;
  }

  async function sources(id, opts) {
    const data = await sourcesWithStatus(id, opts);
    return data ? data.sources : null;
  }

  async function launch(id, target, source, { noLaunch = false, ifNeeded = false } = {}) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = files(id, target);
    keepInstalled(file);
    fs.rmSync(file.result, { force: true });
    const log = fs.openSync(file.log, 'w', 0o600);
    try {
      const args = [
        id, '--on', target, '--result', file.result,
        ...(source ? ['--from', source] : []),
        ...(noLaunch ? ['--no-launch'] : []),
        ...(ifNeeded ? ['--if-needed'] : []),
      ];
      const child = spawn(command, args, { detached: true, stdio: ['ignore', log, log], cwd: dir });
      const failed = await new Promise((resolve) => { child.once('spawn', () => resolve(null)); child.once('error', resolve); });
      if (failed) return { status: 500, error: `Could not start the update: ${failed.message}` };
      fs.writeFileSync(file.job, JSON.stringify({ startedAt: new Date().toISOString(), pid: child.pid }));
      child.unref();
    } finally {
      fs.closeSync(log);
    }
    return { status: 200 };
  }

  return {
    sources,
    sourcesWithStatus,

    async status() {
      const list = await apps();
      return { apps: list.map((app) => ({ ...app, targets: app.targets.map(({ steps, ...target }) => target) })), jobs: jobs(list) };
    },

    /**
     * Starts one update. Only one runs at a time, because several could restart the same things, except on the
     * different machines of an app that says it can (`parallel`). `source` is one of `sources()`.
     */
    async start(id, target, source = null, options = {}) {
      const app = await find(id, target);
      if (!app) return { status: 404, error: 'Unknown app.' };
      const noLaunch = options?.noLaunch === true;
      const ifNeeded = options?.ifNeeded === true;
      if (noLaunch && !app.noLaunch) return { status: 400, error: 'This app does not support installing without opening.' };
      if (source !== null) {
        const wanted = (list) => list?.find((s) => s.id === source && s.targets.includes(target));
        if (!wanted(await sources(id)) && !wanted(await sources(id, { fresh: true }))) return { status: 400, error: 'That version is not available any more.' };
      }
      // Nothing may wait between this check and `starting`, or two could start at once.
      const list = listed.apps;
      if (jobs(list).some((j) => j.running && !(app.parallel && j.app === id && j.target !== target))) return { status: 409, error: 'Another update is still running.' };
      starting.add(`${id}.${target}`);
      try {
        return await launch(id, target, source, { noLaunch, ifNeeded });
      } finally {
        starting.delete(`${id}.${target}`);
      }
    },

    /** Which version would be installed, without installing it. */
    async check(id) {
      const app = await find(id);
      if (!app?.check) return null;
      if (!checks.has(id)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, `${id}.check.json`);
        fs.rmSync(file, { force: true });
        checks.set(id, exec(command, [id, '--check', '--result', file], { timeout: 90_000, cwd: dir })
          .catch(() => {})
          .then(() => cleanResult(readJson(file) || { error: 'No answer from update-app.' }))
          .finally(() => checks.delete(id)));
      }
      return checks.get(id);
    },
  };
}
