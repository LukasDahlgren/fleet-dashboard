// Labs are extra features for a specific setup. A fresh install leaves them off.
// Turning one off hides it and leaves the data alone.
import fs from 'node:fs';
import { REPO_RE, t3Repo } from './t3.mjs';

export const LAB_KEYS = ['accounts', 'updates', 't3', 'cloud'];

function isLabsObject(raw) {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function cloudConfigured(block) {
  return Boolean(block) && typeof block === 'object' && !Array.isArray(block);
}

/** Saved Labs-page toggles. Unknown keys and non-booleans are dropped. */
export function readSavedLabs(raw) {
  if (!isLabsObject(raw)) return {};
  const saved = {};
  for (const key of LAB_KEYS) {
    if (typeof raw[key] === 'boolean') saved[key] = raw[key];
  }
  return saved;
}

function labsFromConfig(config, { updateAppPath } = {}) {
  const raw = config?.labs;
  if (isLabsObject(raw)) {
    return Object.fromEntries(LAB_KEYS.map((key) => [key, raw[key] === true]));
  }
  return {
    accounts: true,
    updates: Boolean(updateAppPath && fs.existsSync(updateAppPath)),
    t3: Boolean(t3Repo(config?.t3)),
    cloud: cloudConfigured(config?.cloud),
  };
}

/**
 * Which Labs are on.
 * When `labs` is present, each key is off unless it is true.
 * When `labs` is omitted, a Lab stays on if this install already uses it:
 * Accounts stay on, Updates if `update-app` is present, T3 if `t3` is set, cloud if `cloud` is set.
 * A boolean in `saved` (from prefs.json, written by the Labs page) wins over that default.
 */
export function resolveLabs(config, { updateAppPath, saved } = {}) {
  const base = labsFromConfig(config, { updateAppPath });
  const overlay = readSavedLabs(saved);
  return Object.fromEntries(LAB_KEYS.map((key) => [key, Object.hasOwn(overlay, key) ? overlay[key] : base[key]]));
}

/** Whether each Lab has the config it needs to actually run. Accounts need none. */
export function labReady(config, { updateAppPath } = {}) {
  const repo = config?.t3?.repo;
  return {
    accounts: true,
    updates: Boolean(updateAppPath && fs.existsSync(updateAppPath)),
    t3: typeof repo === 'string' && REPO_RE.test(repo),
    cloud: cloudConfigured(config?.cloud),
  };
}

/** What the Labs page should say when a Lab is on but cannot start. */
export function labNotes(labs, ready) {
  const notes = {};
  if (labs?.updates && !ready?.updates) notes.updates = 'update-app is not installed on the Hub Mac.';
  if (labs?.t3 && !ready?.t3) notes.t3 = 'Set t3.repo in config.json to a GitHub repository such as owner/name.';
  if (labs?.cloud && !ready?.cloud) notes.cloud = 'Add a cloud block in config.json. Tokens stay in Keychain.';
  return notes;
}

/** Known energy-mode names the PC agent reports. */
const ENERGY_MODES = new Set(['RemoteLow', 'RemoteHigh', 'Normal', 'Mixed', 'Remote']);

/** Whether this Windows machine has energy modes. */
export function machineHasEnergyModes(raw) {
  if (typeof raw?.energyModes === 'boolean') return raw.energyModes;
  return ENERGY_MODES.has(raw?.mode);
}
