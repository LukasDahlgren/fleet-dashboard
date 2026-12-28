import fs from 'node:fs';
import { processKey } from './processes.mjs';
import { MAX_APPS } from './apps.mjs';
import { MAX_LAYOUTS, readLayouts, validateLayout } from './layouts.mjs';

export const MAX_PINS = 20;
export const MAX_NAME_LENGTH = 100;
export const MAX_QUICK_ACCESS = 12;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Returns a cleaned copy (trimmed names, duplicates dropped) or throws with a readable message. */
export function validatePrefs(input, machineIds) {
  if (!isPlainObject(input) || !isPlainObject(input.pinnedProcesses)) {
    throw new Error('Expected { pinnedProcesses: { [machineId]: string[] } }.');
  }
  const pinnedProcesses = {};
  for (const [id, names] of Object.entries(input.pinnedProcesses)) {
    if (!machineIds.includes(id)) throw new Error(`Unknown machine: ${id}`);
    if (!Array.isArray(names)) throw new Error(`Pinned processes for ${id} must be a list.`);
    const seen = new Set();
    const clean = [];
    for (const raw of names) {
      if (typeof raw !== 'string') throw new Error('Process names must be text.');
      const name = raw.trim();
      const key = processKey(name);
      if (!key) throw new Error('Process names cannot be empty.');
      if (name.length > MAX_NAME_LENGTH) throw new Error(`Process names can have at most ${MAX_NAME_LENGTH} characters.`);
      if (/\p{Cc}/u.test(name)) throw new Error('Process names cannot contain control characters.');
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push(name);
    }
    if (clean.length > MAX_PINS) throw new Error(`You can pin at most ${MAX_PINS} processes per machine.`);
    pinnedProcesses[id] = clean;
  }
  return { pinnedProcesses };
}

/** App shortcuts read back from disk. The Hub wrote them itself, so damaged entries are just skipped. */
function readApps(stored, machineIds) {
  const apps = {};
  for (const id of machineIds) {
    const list = Array.isArray(stored?.[id]) ? stored[id] : [];
    const clean = list
      .filter((a) => [a?.id, a?.name, a?.process].every((v) => typeof v === 'string' && v))
      .map(({ id: appId, name, process }) => ({ id: appId, name, process }));
    if (clean.length) apps[id] = clean;
  }
  return apps;
}

const readQuickAccess = (stored) => (Array.isArray(stored) ? [...new Set(stored.filter((id) => typeof id === 'string' && id))].slice(0, MAX_QUICK_ACCESS) : []);

/** Preferences kept in memory and mirrored to a JSON file on the Hub. */
export function createPrefsStore(filePath, machineIds) {
  let prefs = { pinnedProcesses: {}, apps: {}, quickAccess: [], layouts: {} };
  try {
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    // Skip machines that have since left config.json instead of rejecting the whole file.
    const known = Object.entries(stored?.pinnedProcesses || {}).filter(([id]) => machineIds.includes(id));
    prefs = { ...validatePrefs({ pinnedProcesses: Object.fromEntries(known) }, machineIds), apps: readApps(stored?.apps, machineIds), quickAccess: readQuickAccess(stored?.quickAccess), layouts: readLayouts(stored?.layouts) };
  } catch (err) {
    if (err?.code !== 'ENOENT') console.error(`[fleet-dashboard] Ignoring unreadable ${filePath}: ${err.message}`);
  }

  function save(next) {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    prefs = next;
    return prefs;
  }

  return {
    get: () => prefs,
    /** Replaces the lists of the machines in `input`; other machines keep theirs. */
    update(input) {
      const clean = validatePrefs(input, machineIds);
      return save({ ...prefs, pinnedProcesses: { ...prefs.pinnedProcesses, ...clean.pinnedProcesses } });
    },
    /** `app` must come from the machine's own list of installed apps. */
    addApp(machineId, { id, name, process }) {
      const list = prefs.apps[machineId] || [];
      if (list.some((a) => a.id === id)) return prefs;
      if (list.length >= MAX_APPS) throw new Error(`You can add at most ${MAX_APPS} apps per machine.`);
      return save({ ...prefs, apps: { ...prefs.apps, [machineId]: [...list, { id, name, process }] } });
    },
    /** `id` is a service or project id. Pins of apps that are gone are kept, since a host can be briefly unreadable. */
    setQuickAccess(id, pinned) {
      const others = prefs.quickAccess.filter((x) => x !== id);
      if (pinned === (others.length < prefs.quickAccess.length)) return prefs;
      if (pinned && others.length >= MAX_QUICK_ACCESS) throw new Error(`Quick access has room for ${MAX_QUICK_ACCESS}. Unpin something first.`);
      return save({ ...prefs, quickAccess: pinned ? [...others, id] : others });
    },
    /** Replaces one part of the UI's layout. An empty one goes back to the default. */
    setLayout(input) {
      const { surface, layout } = validateLayout(input);
      const { [surface]: previous, ...others } = prefs.layouts;
      if (!layout && !previous) return prefs;
      if (layout && Object.keys(others).length >= MAX_LAYOUTS) throw new Error('Too many saved layouts. Reset one first.');
      return save({ ...prefs, layouts: layout ? { ...others, [surface]: layout } : others });
    },
    removeApp(machineId, appId) {
      const list = prefs.apps[machineId] || [];
      return save({ ...prefs, apps: { ...prefs.apps, [machineId]: list.filter((a) => a.id !== appId) } });
    },
  };
}
