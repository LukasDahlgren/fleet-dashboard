import { sanitizeServiceOutput } from '../services/schema.mjs';

const ALMOST_FULL = 0.9;

/** Counted in 1024s, like Google does, so a 5 TB plan reads as 5 TB. */
export function storageSize(bytes) {
  const [unit, power, decimals] = bytes >= 1024 ** 4 ? ['TB', 4, 2] : bytes >= 1024 ** 3 ? ['GB', 3, 1] : ['MB', 2, 0];
  return `${Number((bytes / 1024 ** power).toFixed(decimals))} ${unit}`;
}

export default {
  id: 'gdrive',
  name: 'Google Drive',
  /** rclone has its own Google login. */
  needsToken: false,
  refreshMs: 300_000,
  async load({ options, rcloneAbout }) {
    const { total, used, other = 0, trashed = 0 } = await rcloneAbout(options.remote);
    if (!Number.isFinite(used)) throw new Error('No storage numbers from rclone');
    // `used` is Drive alone, but Gmail and Photos count towards the same plan.
    return [{ key: 'gdrive', name: 'Google Drive', group: 'google', state: 'running', parts: [], storage: { total, used: used + other, drive: used, other, trashed } }];
  },
  service(app, { stale, icon }) {
    const { total, used, drive, other, trashed } = app.storage;
    const almostFull = Boolean(total) && used / total >= ALMOST_FULL;
    const manage = { label: 'Manage storage', url: 'https://one.google.com/storage' };
    const row = (label, bytes, sub) => ({ kind: 'kv', label, value: storageSize(bytes), sub, mono: false });
    return sanitizeServiceOutput({
      id: app.id,
      name: app.name,
      icon: icon || 'gdrive',
      machineId: 'cloud',
      machineName: 'Google',
      running: !stale,
      degraded: stale || almostFull,
      statusText: stale ? 'Status unknown' : total ? `${storageSize(used)} of ${storageSize(total)} used` : `${storageSize(used)} used`,
      url: 'https://drive.google.com/',
      link: manage,
      alert: stale ? { tone: 'warn', title: 'Status unknown', text: "Fleet can't read Google Drive right now, so this may be out of date." }
        : almostFull ? { tone: 'warn', title: 'Storage is almost full', text: `${storageSize(Math.max(0, total - used))} left. Gmail stops receiving mail when it runs out.`, link: manage }
        : null,
      // Without a limit there is no total.
      usage: total ? {
        label: 'Storage',
        value: `${storageSize(used)} of ${storageSize(total)}`,
        note: `${storageSize(Math.max(0, total - used))} free`,
        pct: used / total * 100,
        ...(almostFull && { tone: 'warn' }),
      } : null,
      sections: [{
        id: 'storage',
        title: 'Used by',
        rows: [row('Drive', drive, trashed > 0 ? `${storageSize(trashed)} of it in the trash` : null), row('Gmail and Photos', other)],
      }],
    });
  },
};
