// Added to TailRemote's page when Fleet shows it on a phone: Esc, Back and Forward buttons.
// They press keys on the page's own picture, so TailRemote sends them like a real keyboard's.
import './keys.js';

const stage = document.getElementById('stage');
const keyboard = document.getElementById('dockKeyboard');

const arrow = (d) => `<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const BUTTONS = [
  { id: 'esc', label: 'Escape', face: 'Esc', keys: ['Escape'] },
  { id: 'back', label: 'Back', face: arrow('M10 3.5 5.5 8l4.5 4.5'), keys: ['AltLeft', 'ArrowLeft'] },
  { id: 'forward', label: 'Forward', face: arrow('M6 3.5 10.5 8 6 12.5'), keys: ['AltLeft', 'ArrowRight'] },
];
const NAMES = { AltLeft: 'Alt' };

function press(type, code, altKey) {
  stage.dispatchEvent(new KeyboardEvent(type, { code, key: NAMES[code] || code, altKey, bubbles: true, cancelable: true }));
}

function tap(keys) {
  const alt = keys.includes('AltLeft');
  for (const code of keys) press('keydown', code, alt);
  for (const code of [...keys].reverse()) press('keyup', code, alt && code !== 'AltLeft');
}

if (stage && keyboard) {
  let after = keyboard;
  for (const { id, label, face, keys } of BUTTONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `touch-only fleet-key fleet-${id}`;
    button.setAttribute('aria-label', label);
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
      tap(keys);
    });
    after.after(button);
    after = button;
  }
}
