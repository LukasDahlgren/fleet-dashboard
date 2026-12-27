import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CATEGORIES = ['ai', 'hosting', 'domains', 'tools', 'other'];
export const CYCLES = ['monthly', 'yearly', 'usage', 'free'];
export const MAX_ACCOUNTS = 300;

const CYCLE_MONTHS = { monthly: 1, yearly: 12 };
// Yearly charges are bigger and easier to forget, so they get more notice.
const LEAD_DAYS = { trial: 3, monthly: 3, yearly: 7, usage: 3 };
export const REMIND_FROM_HOUR = 9;
export const REMIND_UNTIL_HOUR = 21;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && !v.trim());
const pad = (n) => String(n).padStart(2, '0');

/* ---------- Dates: plain YYYY-MM-DD in the Hub's own time zone ---------- */
export const localDate = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function addMonths(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = total % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return `${year}-${pad(month + 1)}-${pad(Math.min(d, lastDay))}`;
}

/** The first charge on or after `today`. Monthly and yearly dates roll forward by themselves. */
export function nextCharge(date, cycle, today) {
  if (!date || date >= today) return date || null;
  const step = CYCLE_MONTHS[cycle];
  if (!step) return null;
  const [y, m] = date.split('-').map(Number);
  const [ty, tm] = today.split('-').map(Number);
  // Always counted from the original date, so the 31st doesn't drift after a short month.
  let n = Math.floor(((ty - y) * 12 + tm - m) / step) * step;
  while (addMonths(date, n) < today) n += step;
  return addMonths(date, n);
}

/** What happens next: a trial ending or a charge. Null when nothing is known. */
export function accountDue(account, today) {
  const isTrial = Boolean(account.trialEnds && account.trialEnds >= today);
  const date = isTrial ? account.trialEnds
    : account.cycle === 'free' ? null : nextCharge(account.nextRenewal, account.cycle, today);
  if (!date) return null;
  const days = dayNumber(date) - dayNumber(today);
  const lead = isTrial ? LEAD_DAYS.trial : LEAD_DAYS[account.cycle] ?? 3;
  return { kind: isTrial ? 'trial' : 'renewal', date, days, soon: days <= lead };
}

/** Cost per month in each currency. Yearly plans are spread out; usage counts its latest bill. */
export function monthlyTotals(accounts) {
  const totals = {};
  for (const { cost, currency, cycle } of accounts) {
    if (!cost || !currency || !cycle || cycle === 'free') continue;
    totals[currency] = (totals[currency] || 0) + cost / (CYCLE_MONTHS[cycle] || 1);
  }
  return totals;
}

/* ---------- Validation ---------- */
function text(value, label, max) {
  if (isBlank(value)) return null;
  if (typeof value !== 'string') throw new Error(`${label} must be text.`);
  const clean = value.trim();
  if (clean.length > max) throw new Error(`${label} can have at most ${max} characters.`);
  if (/[^\P{Cc}\n\r\t]/u.test(clean)) throw new Error(`${label} cannot contain control characters.`);
  return clean;
}

function link(value, label) {
  const raw = text(value, label, 500);
  if (!raw) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d/.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error(`${label} is not a valid web address.`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error(`${label} must be a web address.`);
  if (url.username || url.password) throw new Error(`${label} cannot contain a username or password.`);
  return url.href;
}

function choice(value, label, options, fallback) {
  const clean = text(value, label, 40)?.toLowerCase();
  if (!clean) return fallback;
  if (!options.includes(clean)) throw new Error(`${label} must be one of: ${options.join(', ')}.`);
  return clean;
}

function date(value, label) {
  const clean = text(value, label, 20);
  if (clean && !isDate(clean)) throw new Error(`${label} must be a real date, like 2027-01-31.`);
  return clean;
}

function amount(value) {
  if (isBlank(value)) return null;
  const n = typeof value === 'string' ? Number(value.trim().replace(',', '.')) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 10_000_000) throw new Error('Cost must be a number, 0 or higher.');
  return Math.round(n * 100) / 100;
}

/** Returns a clean copy with every field set, or throws with a readable message. */
export function validateAccount(input) {
  if (!isPlainObject(input)) throw new Error('Expected an account.');
  const name = text(input.name, 'Name', 80);
  if (!name) throw new Error('Name is required.');
  const currency = text(input.currency, 'Currency', 10)?.toUpperCase() ?? null;
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw new Error('Currency must be a three-letter code, like SEK.');
  const projects = input.projects ?? [];
  if (!Array.isArray(projects) || projects.length > 30) throw new Error('Projects must be a list of at most 30 names.');
  return {
    name,
    category: choice(input.category, 'Category', CATEGORIES, 'other'),
    url: link(input.url, 'Link'),
    billingUrl: link(input.billingUrl, 'Billing link'),
    cost: amount(input.cost),
    currency,
    cycle: choice(input.cycle, 'Billing', CYCLES, null),
    nextRenewal: date(input.nextRenewal, 'Next renewal'),
    trialEnds: date(input.trialEnds, 'Trial end'),
    login: text(input.login, 'Login', 200),
    projects: [...new Set(projects.map((p) => text(p, 'Project', 80)).filter(Boolean))],
    note: text(input.note, 'Note', 1000),
    remind: input.remind !== false,
  };
}

/* ---------- Reminder text ---------- */
function money({ cost, currency }) {
  if (cost === null) return '';
  return currency ? `${cost} ${currency}` : String(cost);
}
const inDays = (days) => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`);
const dueText = (due) => `${due.kind === 'trial' ? 'trial ends' : 'renews'} ${inDays(due.days)}`;

export function reminderMessage(items) {
  if (items.length === 1) {
    const [{ account, due }] = items;
    return { title: `${account.name} ${dueText(due)}`, body: [money(account), due.date].filter(Boolean).join(' · ') };
  }
  return {
    title: `${items.length} accounts need a look`,
    body: items.map(({ account, due }) => [`${account.name} ${dueText(due)}`, money(account)].filter(Boolean).join(', ')).join('\n').slice(0, 800),
  };
}

/* ---------- Store ---------- */
export function createAccountStore({ dataDir }) {
  const filePath = path.join(dataDir, 'accounts.json');
  let accounts = [];
  try {
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(stored?.accounts)) throw new Error('no account list');
    accounts = stored.accounts.map((a) => {
      if (typeof a?.id !== 'string') throw new Error('account without id');
      return { id: a.id, ...validateAccount(a), reminded: typeof a.reminded === 'string' ? a.reminded : null };
    });
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // Typed in by hand, so keep the damaged file instead of letting the next save replace it.
      const backup = `${filePath}.damaged-${Date.now()}`;
      fs.copyFileSync(filePath, backup);
      accounts = [];
      console.error(`[accounts] Could not read accounts.json (${err.message}). Kept a copy at ${backup}`);
    }
  }

  function save(next) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, accounts: next }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    accounts = next;
  }
  const withId = (clean) => ({ id: `acc_${crypto.randomBytes(8).toString('hex')}`, ...clean, reminded: null });
  function assertRoom(count) {
    if (accounts.length + count > MAX_ACCOUNTS) throw new Error(`You can have at most ${MAX_ACCOUNTS} accounts.`);
  }

  let sending = false;

  return {
    view(now = new Date()) {
      const today = localDate(now);
      return {
        accounts: accounts.map(({ reminded, ...a }) => ({ ...a, due: accountDue(a, today) })),
        monthly: monthlyTotals(accounts),
      };
    },
    add(input) {
      const account = withId(validateAccount(input));
      assertRoom(1);
      save([...accounts, account]);
      return account;
    },
    update(id, input) {
      const old = accounts.find((a) => a.id === id);
      if (!old) return null;
      const account = { ...old, ...validateAccount(input) };
      save(accounts.map((a) => (a.id === id ? account : a)));
      return account;
    },
    remove(id) {
      if (!accounts.some((a) => a.id === id)) return false;
      save(accounts.filter((a) => a.id !== id));
      return true;
    },
    /** Adds what's new. Names already in the list are skipped, so importing again never undoes edits. */
    importAll(list) {
      if (!Array.isArray(list) || !list.length) throw new Error('Expected a list of accounts.');
      const existing = new Set(accounts.map((a) => a.name.toLowerCase()));
      const seen = new Set();
      const added = [];
      list.forEach((raw, i) => {
        let clean;
        try {
          clean = validateAccount(raw);
        } catch (err) {
          const name = typeof raw?.name === 'string' ? ` (${raw.name.slice(0, 80)})` : '';
          throw new Error(`Entry ${i + 1}${name}: ${err.message}`);
        }
        const key = JSON.stringify([clean.name.toLowerCase(), clean.login?.toLowerCase()]);
        if (existing.has(clean.name.toLowerCase()) || seen.has(key)) return;
        seen.add(key);
        added.push(withId(clean));
      });
      assertRoom(added.length);
      if (added.length) save([...accounts, ...added]);
      return { added: added.length, skipped: list.length - added.length };
    },
    /**
     * Sends one notification for everything newly due. Something counts as reminded only once a
     * device got it, so reminders missed while the Hub slept or was offline go out later.
     */
    async sendReminders(send, now = new Date()) {
      if (sending || now.getHours() < REMIND_FROM_HOUR || now.getHours() >= REMIND_UNTIL_HOUR) return 0;
      const today = localDate(now);
      const keyOf = (due) => `${due.kind}:${due.date}`;
      const items = accounts
        .filter((a) => a.remind)
        .map((account) => ({ account, due: accountDue(account, today) }))
        .filter(({ account, due }) => due?.soon && account.reminded !== keyOf(due))
        .sort((a, b) => a.due.days - b.due.days);
      if (!items.length) return 0;
      sending = true;
      try {
        const { sent } = await send(reminderMessage(items));
        if (!sent) return 0;
        const keys = new Map(items.map(({ account, due }) => [account.id, keyOf(due)]));
        save(accounts.map((a) => (keys.has(a.id) ? { ...a, reminded: keys.get(a.id) } : a)));
        return items.length;
      } finally {
        sending = false;
      }
    },
  };
}
