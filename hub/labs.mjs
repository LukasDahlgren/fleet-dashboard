// Labs are extra features for a specific setup. A fresh install leaves them off.
// Turning one off hides it and leaves the data alone.
import fs from 'node:fs';
import { t3Repo } from './t3.mjs';

export const LAB_KEYS = ['accounts', 'updates', 't3', 'cloud'];

function isLabsObject(raw) {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function cloudConfigured(block) {
  return Boolean(block) && typeof block === 'object' && !Array.isArray(block);
}

/**
 * Which Labs are on.
 * When `labs` is present, each key is off unless it is true.
 * When `labs` is omitted, a Lab stays on if this install already uses it:
 * Accounts stay on, Updates if `update-app` is present, T3 if `t3` is set, cloud if `cloud` is set.
 */
export function resolveLabs(config, { updateAppPath } = {}) {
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

/** Known energy-mode names the PC agent reports. */
const ENERGY_MODES = new Set(['RemoteLow', 'RemoteHigh', 'Normal', 'Mixed', 'Remote']);

/** Whether this Windows machine has energy modes. */
export function machineHasEnergyModes(raw) {
  if (typeof raw?.energyModes === 'boolean') return raw.energyModes;
  return ENERGY_MODES.has(raw?.mode);
}
