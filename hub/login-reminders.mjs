import fs from 'node:fs';
import path from 'node:path';
import { REMIND_FROM_HOUR, REMIND_UNTIL_HOUR } from './accounts.mjs';

const DAY_MS = 86_400_000;
const EXPIRY_WARN_DAYS = 14;

export const dayText = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** 'expired', 'expiring' or null, for a device from parseTailscaleStatus. */
export function loginState(device, now = Date.now()) {
  if (!device.keyExpiry) return null;
  const left = Date.parse(device.keyExpiry) - now;
  if (left <= 0) return 'expired';
  return left <= EXPIRY_WARN_DAYS * DAY_MS ? 'expiring' : null;
}

function reminderMessage(devices, now) {
  const line = (d) => `${d.suggestedName} ${loginState(d, now) === 'expired' ? 'expired' : 'expires'} ${dayText(Date.parse(d.keyExpiry))}`;
  if (devices.length === 1) return { title: `Tailscale login: ${line(devices[0])}`, body: 'Log in again on the device to keep it on your network.' };
  return { title: `${devices.length} Tailscale logins need a look`, body: devices.map(line).join('\n').slice(0, 800) };
}

/** Tells you once per device and expiry date, two weeks ahead. */
export function createLoginReminders({ dataDir }) {
  const filePath = path.join(dataDir, 'tailscale-reminders.json');
  let reminded = {};
  try {
    reminded = JSON.parse(fs.readFileSync(filePath, 'utf8')).reminded || {};
  } catch { /* none sent yet; at worst one is repeated */ }
  let sending = false;

  return {
    /** Counts as reminded only once a device got it, so missed ones go out later. */
    async send(notify, devices, now = new Date()) {
      if (sending || now.getHours() < REMIND_FROM_HOUR || now.getHours() >= REMIND_UNTIL_HOUR) return 0;
      const keyOf = (d) => d.dnsName || d.tailscaleIp;
      const due = devices.filter((d) => loginState(d, now.getTime()) && reminded[keyOf(d)] !== d.keyExpiry);
      if (!due.length) return 0;
      sending = true;
      try {
        const { sent } = await notify(reminderMessage(due, now.getTime()));
        if (!sent) return 0;
        reminded = { ...reminded, ...Object.fromEntries(due.map((d) => [keyOf(d), d.keyExpiry])) };
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        const tmp = `${filePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, reminded }, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(tmp, filePath);
        return due.length;
      } finally {
        sending = false;
      }
    },
  };
}
