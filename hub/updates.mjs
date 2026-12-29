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
// As in T3Link.swift: only a draft, never pairing or another link.
const DRAFT_RE = /^t3code:\/\/new\?repo=[A-Za-z0-9.\-_%]+&prompt=[^&#\s]+$/;
const LIST_MS = 60_000;
const LONGEST_MS = 30 * 60_000;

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
    }));
    return ID_RE.test(app?.id) && targets.length ? { id: app.id, name: text(app.name, 60) || app.id, check: app.check === true, commitUrl: commitLink(app), targets } : null;
  }).filter(Boolean);
}

function cleanResult(raw) {
  return {
    ok: raw?.ok === true,
    ...(raw?.current === true ? { current: true } : {}), // a check found nothing newer
    summary: text(raw?.summary, 300),
    error: text(raw?.error, 1000) || null,
    link: DRAFT_RE.test(raw?.link || '') ? raw.link : null,
  };
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}
function logTail(file) {
  try {
    const log = fs.readFileSync(file, 'utf8').slice(-6000);
    return log.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[^\P{Cc}\n]/gu, '').split('\n').filter((line) => line.trim()).slice(-14).join('\n');
  } catch { return ''; }
}

export function createUpdates({ command, dir }) {
  let listed = { at: 0, apps: [] };
  const checks = new Map(); // app id -> the check that is running
  const files = (app, target) => {
    const base = path.join(dir, `${app}.${target}`);
    return { job: `${base}.job.json`, result: `${base}.result.json`, log: `${base}.log` };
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

  function job(app, target) {
    const file = files(app, target);
    const started = readJson(file.job);
    if (!started) return null;
    const result = readJson(file.result);
    const base = { app, target, startedAt: started.startedAt };
    if (result) return { ...base, running: false, finishedAt: fs.statSync(file.result).mtime.toISOString(), ...cleanResult(result), ...(result.ok ? {} : { log: logTail(file.log) }) };
    if (Date.now() - Date.parse(started.startedAt) < LONGEST_MS && isAlive(started.pid)) {
      return { ...base, running: true, line: logTail(file.log).split('\n').at(-1).slice(0, 160) };
    }
    const log = logTail(file.log);
    return { ...base, running: false, finishedAt: null, ok: false, summary: '', error: failureLine(log), link: null, log };
  }

  const jobs = (list) => list.flatMap((app) => app.targets.map((target) => job(app.id, target.id))).filter(Boolean);
  const find = async (id, targetId) => {
    const app = (await apps()).find((a) => a.id === id);
    return app && (targetId === undefined || app.targets.some((t) => t.id === targetId)) ? app : null;
  };

  return {
    async status() {
      const list = await apps();
      return { apps: list, jobs: jobs(list) };
    },

    /** Starts one update. Only one runs at a time, because several could restart the same things. */
    async start(id, target) {
      if (!await find(id, target)) return { status: 404, error: 'Unknown app.' };
      const running = jobs(await apps()).find((j) => j.running);
      if (running) return { status: 409, error: 'Another update is still running.' };
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = files(id, target);
      fs.rmSync(file.result, { force: true });
      const log = fs.openSync(file.log, 'w', 0o600);
      try {
        const child = spawn(command, [id, '--on', target, '--result', file.result], { detached: true, stdio: ['ignore', log, log], cwd: dir });
        const failed = await new Promise((resolve) => { child.once('spawn', () => resolve(null)); child.once('error', resolve); });
        if (failed) return { status: 500, error: `Could not start the update: ${failed.message}` };
        fs.writeFileSync(file.job, JSON.stringify({ startedAt: new Date().toISOString(), pid: child.pid }));
        child.unref();
      } finally {
        fs.closeSync(log);
      }
      return { status: 200 };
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
