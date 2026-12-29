// Added to TailRemote's page when Fleet shows it on a phone: Esc, Back, Forward, Shortcuts and Trackpad buttons.
// The first three press keys on the page's own picture, so TailRemote sends them like a real keyboard's.
import { openShortcuts } from './keys.js';
import { createTrackpad, overviewKeys } from './trackpad.js';
import { pictureReady, pressEnter, typePin } from './unlock.js';

const stage = document.getElementById('stage');
const keyboard = document.getElementById('dockKeyboard');

const icon = (shapes) => `<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`;
const arrow = (d) => icon(`<path d="${d}"/>`);
const BUTTONS = [
  { id: 'esc', label: 'Escape', face: 'Esc', keys: ['Escape'] },
  { id: 'back', label: 'Back', face: arrow('M10 3.5 5.5 8l4.5 4.5'), keys: ['AltLeft', 'ArrowLeft'] },
  { id: 'forward', label: 'Forward', face: arrow('M6 3.5 10.5 8 6 12.5'), keys: ['AltLeft', 'ArrowRight'] },
];
const MODIFIERS = { AltLeft: ['Alt', 'altKey'], ControlLeft: ['Control', 'ctrlKey'], MetaLeft: ['Meta', 'metaKey'] };

function tap(keys) {
  const held = {};
  const press = (type, code) => {
    const [key, flag] = MODIFIERS[code] ?? [code];
    if (flag) held[flag] = type === 'keydown';
    stage.dispatchEvent(new KeyboardEvent(type, { code, key, ...held, bubbles: true, cancelable: true }));
  };
  for (const code of keys) press('keydown', code);
  for (const code of [...keys].reverse()) press('keyup', code);
}

/** 'windows', 'macos' or 'linux', from the status TailRemote writes into its page. */
function platform() {
  const status = [...document.scripts].find((s) => s.textContent.startsWith('window.__trInitialStatus='));
  return status?.textContent.match(/"platform":"(\w+)"/)?.[1];
}

if (openShortcuts) {
  BUTTONS.push({ id: 'shortcuts', label: 'Shortcuts', face: icon('<path d="M9 1.75 3.5 9H8l-1 5.25L12.5 7H8z"/>'), run: openShortcuts });
}
const picture = document.getElementById('screen');
if (stage && keyboard && picture) {
  const trackpad = createTrackpad({
    stage,
    picture,
    field: document.getElementById('softKeyboard'),
    machine: document.querySelector('script[data-machine]')?.dataset.machine,
    overview: () => tap(overviewKeys(platform())),
    onChange: (on) => document.querySelector('.fleet-trackpad-key')?.setAttribute('aria-pressed', String(on)),
  });
  BUTTONS.push({ id: 'trackpad-key', label: 'Trackpad', face: icon('<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M1.75 10h12.5M8 10v3.25"/>'), run: trackpad.toggle, pressed: false });
}

if (stage && keyboard) {
  let after = keyboard;
  for (const { id, label, face, keys, run = () => tap(keys), pressed } of BUTTONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `touch-only fleet-key fleet-${id}`;
    button.setAttribute('aria-label', label);
    if (pressed !== undefined) button.setAttribute('aria-pressed', String(pressed));
    button.innerHTML = face;
    // Keeps the picture focused, and TailRemote's own touch handling out of it.
    for (const type of ['pointerdown', 'pointerup', 'touchstart', 'touchend']) {
      button.addEventListener(type, (e) => {
        e.stopPropagation();
        if (type === 'pointerdown') e.preventDefault();
      });
    }
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      run();
    });
    after.after(button);
    after = button;
  }
}

// MARK: Unlocking a PC. Fleet, around this page, checks Face ID and sends a ticket for the PIN.

const HOLD_MS = 15_000;
let holding = 0;

async function ask(path, body) {
  const res = await fetch(`/__fleet/${path}`, body ? { method: 'POST', body: JSON.stringify(body), cache: 'no-store' } : { cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'The Hub did not answer.');
  return data;
}

async function unlocksWithin(ms) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
    if ((await ask('lock').catch(() => null))?.locked === false) return true;
  }
  return false;
}

/** While this page is open the PC stays unlocked. The PC locks itself soon after this stops. */
function keepUnlocked() {
  const renew = () => void ask('hold', {}).catch(() => {});
  renew();
  clearInterval(holding);
  holding = setInterval(renew, HOLD_MS);
}

async function unlock(ticket) {
  if (!await pictureReady(15_000)) throw new Error('The screen is not showing yet. Try again in a moment.');
  const { pin } = await ask('unlock', { ticket });
  await typePin(pin);
  if (await unlocksWithin(5000)) return;
  pressEnter();
  if (!await unlocksWithin(8000)) throw new Error('The PC is still locked. Check what its screen says.');
}

if (parent !== window) {
  addEventListener('message', async (e) => {
    if (e.source !== parent || e.data?.type !== 'fleet-unlock') return;
    // Fleet is on the same host, on another port.
    const from = new URL(e.origin);
    if (from.protocol !== 'https:' || from.hostname !== location.hostname) return;
    let error;
    try {
      await unlock(e.data.ticket);
      keepUnlocked();
    } catch (err) {
      error = err.message;
    }
    parent.postMessage({ type: 'fleet-unlock-done', error }, e.origin);
  });
  // The page was loaded again while Fleet's unlock still counts, so it takes over the hold.
  ask('lock').then((lock) => { if (lock.held && !lock.locked) keepUnlocked(); }).catch(() => {});
}
