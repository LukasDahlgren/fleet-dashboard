// Fleet's keys on a phone, in place of the two rows TailRemote shows above the iPhone's keyboard: shortcuts, a line with
// what you typed, a see-through keyboard for landscape, and a box to write longer text in.
//
// They live inside TailRemote's own key bar, so it keeps the pointer visible above them. Its buttons stay there, hidden,
// and are pressed from here. Text goes through its hidden text field, which sends characters rather than keys, so å and €
// don't depend on the machine's keyboard layout. If TailRemote renames its buttons, its own two rows show instead.
const stage = document.getElementById('stage');
const bar = document.getElementById('keyBar');
const field = document.getElementById('softKeyboard');
const opener = document.getElementById('dockKeyboard');

const BLANK = '\u200b'; // TailRemote keeps this in its field, so there is always something to delete
const NATIVE = {
  other: { ctrl: 'Ctrl', win: 'Win', alt: 'Alt', shift: 'Shift', copy: '^C', paste: '^V' },
  mac: { ctrl: '⌃', win: '⌘', alt: '⌥', shift: '⇧', copy: '⌘C', paste: '⌘V' },
};
const NAMED = { esc: 'Esc', tab: 'Tab', del: 'Del', up: '▲', down: '▼', left: '◀', right: '▶', hide: '⌄' };
const EDITS = { back: 'deleteContentBackward', enter: 'insertLineBreak' };
const REPEATS = new Set(['back', 'del', 'up', 'down', 'left', 'right']);

const svg = (d) => `<svg viewBox="0 0 20 20" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
// Shown for a face of the same name. Any other face is text.
const ICONS = {
  '@undo': svg('<path d="M7 4 3.5 7.500 7 11M4 7.500h7.500a4.250 4.250 0 0 1 0 8.500H8"/>'),
  '@back': svg('<path d="M7.200 4.500H16a1.500 1.500 0 0 1 1.500 1.500v8a1.500 1.500 0 0 1-1.500 1.500H7.200L2.500 10zM10 8l4 4M14 8l-4 4"/>'),
  '@enter': svg('<path d="M16 5v4a2 2 0 0 1-2 2H4.500M8 7.500 4.500 11 8 14.500"/>'),
  '@shift': svg('<path d="M10 3.500 3.500 10.500H7V16h6v-5.500h3.500z"/>'),
  '@shifted': svg('<path fill="currentColor" d="M10 3.500 3.500 10.500H7V16h6v-5.500h3.500z"/>'),
  '@lock': svg('<path fill="currentColor" d="M10 2.500 3.500 9.500H7V13h6V9.500h3.500z"/><path d="M7 16.500h6"/>'),
  '@left': svg('<path d="M15.500 10h-11M8.500 6l-4 4 4 4"/>'),
  '@right': svg('<path d="M4.500 10h11M11.500 6l4 4-4 4"/>'),
  '@up': svg('<path d="M10 15.500v-11M6 8.500l4-4 4 4"/>'),
  '@down': svg('<path d="M10 4.500v11M6 11.500l4 4 4-4"/>'),
  '@hide': svg('<path d="M5 8l5 5 5-5"/>'),
  '@eye': svg('<path d="M2.500 10S5 5 10 5s7.500 5 7.500 5-2.500 5-7.500 5-7.500-5-7.500-5z"/><circle cx="10" cy="10" r="2.200"/>'),
};

// [what it does, face, spoken name, class]
const STRIP = [
  ['copy', 'Copy'], ['paste', 'Paste'], ['undo', '@undo', 'Undo', 'no-abc'], ['all', 'All', 'Select all', 'no-abc'],
  ['esc', 'Esc', 'Escape', 'fk-gap'], ['tab', 'Tab'], ['ctrl', 'Ctrl', 'Control'], ['alt', 'Alt'], ['win', 'Win', 'Windows key'],
  ['enter', '@enter', 'Enter', 'no-abc'], ['back', '@back', 'Backspace', 'no-abc'], ['space', 'space', 'Space', 'only-abc'],
  ['left', '@left', 'Left', 'fk-gap'], ['up', '@up', 'Up'], ['down', '@down', 'Down'], ['right', '@right', 'Right'],
  ['del', 'Del', 'Delete', 'only-tall'],
  ['more', 'More', 'More shortcuts', 'fk-gap'], ['abc', 'ABC', 'Letters'], ['type', 'Type', 'Write in a box'], ['hide', '@hide', 'Hide keys'],
];
// main: Ctrl on a PC, ⌘ on a Mac.
const CHORDS = {
  undo: [['main'], 'z'],
  all: [['main'], 'a'],
  search: [['win'], 's', 'Search'],
  switch: [['alt'], 'tab', 'Alt+Tab'],
  windows: [['win'], 'tab', 'Windows'],
  cut: [['main'], 'x', 'Cut'],
  redo: [['main'], 'y', 'Redo'],
  save: [['main'], 's', 'Save'],
  find: [['main'], 'f', 'Find'],
  desktop: [['win'], 'd', 'Desktop'],
  close: [['alt'], 'F4', 'Close app'],
  newtab: [['main'], 't', 'New tab'],
  closetab: [['main'], 'w', 'Close tab'],
  reload: [['main'], 'r', 'Reload'],
  address: [['main'], 'l', 'Address'],
};
const MAC_CHORDS = {
  search: [['main'], ' ', 'Spotlight'],
  switch: [['main'], 'tab', '⌘Tab'],
  windows: [['ctrl'], 'up', 'Mission Ctrl'],
  redo: [['main', 'shift'], 'z', 'Redo'],
  close: [['main'], 'q', 'Quit app'],
  desktop: null,
};
const LAYERS = {
  letters: ['qwertyuiopå', 'asdfghjklöä', 'zxcvbnm,.-'],
  numbers: ['1234567890+', '!@#€%&/()=?', '-_:;\'"*\\<>'],
  symbols: ['[]{}$£^~`|§', '!@#€%&/()=?', '-_:;\'"*\\<>'],
};

const state = { open: false, mode: 'keys', abc: false, more: false, shift: '', numbers: false, typed: '', masked: false };
let panel;
let handingOver = false; // the iPhone's keyboard closes, but the keys stay

const isTall = () => (screen.orientation?.type ? screen.orientation.type.startsWith('portrait') : innerHeight > innerWidth);
const native = (label) => [...bar.querySelectorAll('.keyBarRow button')].find((b) => b.textContent === label);
const isMac = () => Boolean(native('⌘C'));
const labels = () => (isMac() ? NATIVE.mac : NATIVE.other);
const modButton = (name) => native(labels()[name]) ?? (name === 'win' ? native('Super') : undefined);
const isHeld = (name) => modButton(name)?.getAttribute('aria-pressed') === 'true';
const MODS = ['ctrl', 'alt', 'win', 'shift'];

// MARK: Sending

function hold(name, on = true) {
  if (isHeld(name) !== on) modButton(name)?.click();
}

function sendText(text) {
  field.value = BLANK + text;
  field.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
}

function sendEdit(name) {
  field.dispatchEvent(new InputEvent('beforeinput', { inputType: EDITS[name], bubbles: true, cancelable: true }));
}

function sendNamed(name) {
  if (state.shift) hold('shift');
  if (EDITS[name]) sendEdit(name);
  else {
    native(NAMED[name])?.click();
    setTyped('');
  }
  spendShift();
}

function sendCharacter(char) {
  if (state.shift && MODS.some(isHeld)) hold('shift');
  sendText(char);
  spendShift();
}

function sendChord([mods, key]) {
  for (const mod of mods) hold(mod === 'main' ? (isMac() ? 'win' : 'ctrl') : mod);
  if (key.length === 1) sendText(key);
  else if (NAMED[key]) native(NAMED[key])?.click();
  else for (const type of ['keydown', 'keyup']) stage.dispatchEvent(new KeyboardEvent(type, { code: key, key, bubbles: true, cancelable: true }));
  for (const mod of MODS) hold(mod, false);
  setTyped('');
}

/** Whole text from the box. New lines are pressed as Enter. */
function sendLines(text) {
  text.split(/\r?\n/).forEach((line, i) => {
    if (i) sendEdit('enter');
    if (line) sendText(line);
  });
}

function spendShift() {
  if (state.shift !== 'once') return;
  state.shift = '';
  drawKeys();
}

const chords = () => (isMac() ? { ...CHORDS, ...MAC_CHORDS } : CHORDS);

const ACTIONS = {
  copy: () => { native(labels().copy)?.click(); setTyped(''); },
  paste: () => { native(labels().paste)?.click(); setTyped(''); },
  space: () => sendCharacter(' '),
  shift: () => {
    state.shift = state.shift === '' ? 'once' : state.shift === 'once' ? 'lock' : '';
    drawKeys();
  },
  numbers: () => {
    state.numbers = !state.numbers;
    state.shift = '';
    drawKeys();
  },
  more: () => { state.more = !state.more; draw(); },
  abc: toggleKeyboard,
  type: openBox,
  hide: close,
  mask: () => { state.masked = !state.masked; setTyped(state.typed); },
  boxClose: () => panel.querySelector('textarea').blur(),
  boxSend: () => sendBox(false),
  boxEnter: () => sendBox(true),
};

function act(name) {
  if (ACTIONS[name]) ACTIONS[name]();
  else if (name === 'ctrl' || name === 'alt' || name === 'win') hold(name, !isHeld(name));
  else if (chords()[name]) sendChord(chords()[name]);
  else sendNamed(name);
}

// MARK: What you typed

function setTyped(text) {
  state.typed = text.slice(-200);
  const line = panel?.querySelector('.fk-typed');
  if (!line) return;
  line.classList.toggle('is-empty', !state.typed);
  line.classList.toggle('is-masked', state.masked);
  line.setAttribute('aria-label', state.masked ? 'Typed text hidden. Tap to show it.' : 'Typed text. Tap to hide it.');
  line.firstElementChild.textContent = !state.typed ? (state.masked ? 'Typed text is hidden' : 'What you type shows here')
    : state.masked ? '•'.repeat([...state.typed].length) : state.typed;
}

function noteText() {
  const text = field.value.replace(BLANK, '');
  if (!text) return;
  setTyped(MODS.some(isHeld) ? '' : state.typed + text);
}

function noteEdit(e) {
  if (e.target !== field || e.isComposing) return;
  if (e.inputType === EDITS.back) setTyped(MODS.some(isHeld) ? '' : [...state.typed].slice(0, -1).join(''));
  else if (e.inputType === EDITS.enter || e.inputType === 'insertParagraph') setTyped('');
}

// MARK: Opening and closing

/** Shows TailRemote's key bar without the iPhone's keyboard. */
function open() {
  state.open = true;
  if (state.mode === 'native') state.mode = 'keys';
  field.dispatchEvent(new FocusEvent('focus'));
  mount();
}

function close() {
  state.open = false;
  state.mode = 'keys';
  state.more = false;
  state.shift = '';
  for (const mod of MODS) hold(mod, false);
  setTyped('');
  panel?.querySelector('textarea').blur();
  native(NAMED.hide)?.click();
}

/** Puts the iPhone's keyboard away and keeps the keys. */
function leaveNative() {
  handingOver = true;
  field.blur();
  handingOver = false;
}

/** Upright there is room for the iPhone's own keyboard. Sideways it would cover most of the picture. */
function toggleKeyboard() {
  if (isTall() && state.mode !== 'native' && !state.abc) return field.focus({ preventScroll: true });
  const show = state.mode === 'native' ? !isTall() : !state.abc;
  if (state.mode === 'native') leaveNative();
  state.mode = 'keys';
  state.abc = show;
  draw();
}

function openBox() {
  const wasNative = state.mode === 'native';
  state.mode = 'type';
  draw();
  handingOver = wasNative;
  panel.querySelector('textarea').focus({ preventScroll: true });
  handingOver = false;
}

function sendBox(enter) {
  const box = panel.querySelector('textarea');
  for (const mod of MODS) hold(mod, false);
  if (box.value) sendLines(box.value);
  if (enter) sendEdit('enter');
  box.value = '';
}

// MARK: Drawing

const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const key = (attribute, value, face, name = '', cls = '') => `<button type="button" class="${cls}" ${attribute}="${escapeHtml(value)}"${name ? ` aria-label="${name}"` : ''}>${ICONS[face] ?? escapeHtml(face)}</button>`;

function build() {
  panel = document.createElement('div');
  panel.className = 'fleet-keys';
  panel.innerHTML = `<button type="button" class="fk-typed" data-act="mask"><span></span>${ICONS['@eye']}</button>
    <div class="fk-more"></div>
    <div class="fk-abc"></div>
    <div class="fk-strip">${STRIP.map(([name, face, spoken, cls]) => key('data-act', name, face, spoken, cls)).join('')}</div>
    <div class="fk-box">${key('data-act', 'boxClose', '@hide', 'Close the box')}<textarea rows="1" maxlength="10000" placeholder="Write, dictate or paste…" aria-label="Text to send"></textarea>${key('data-act', 'boxSend', 'Send', '', 'is-main')}${key('data-act', 'boxEnter', '@enter', 'Send and press Enter')}</div>`;
  panel.addEventListener('pointerdown', onDown);
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) panel.addEventListener(type, stopRepeat);
  // Keeps the focus, and with it the iPhone's keyboard, where it is.
  panel.addEventListener('mousedown', (e) => { if (e.target.localName !== 'textarea') e.preventDefault(); });
  panel.addEventListener('click', onClick);
  const box = panel.querySelector('textarea');
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    sendBox(false);
  });
  // Its Done button also ends up here.
  box.addEventListener('blur', () => {
    if (state.mode !== 'type') return;
    state.mode = 'keys';
    draw();
  });
}

function drawKeys() {
  const upper = state.shift !== '';
  const rows = LAYERS[state.numbers ? (upper ? 'symbols' : 'numbers') : 'letters'];
  const chars = (row) => [...row].map((c) => key('data-char', upper && !state.numbers ? c.toUpperCase() : c, upper && !state.numbers ? c.toUpperCase() : c)).join('');
  const shift = key('data-act', 'shift', state.shift === 'lock' ? '@lock' : upper ? '@shifted' : '@shift', 'Shift', upper ? 'is-on' : '');
  panel.querySelector('.fk-abc').innerHTML = chars(rows[0]) + key('data-act', 'back', '@back', 'Backspace')
    + chars(rows[1]) + key('data-act', 'enter', '@enter', 'Enter')
    + shift + chars(rows[2]) + key('data-act', 'numbers', state.numbers ? 'abc' : '123', state.numbers ? 'Letters' : 'Numbers and symbols');
}

function draw() {
  panel.dataset.mode = state.mode;
  panel.classList.toggle('is-tall', isTall());
  panel.classList.toggle('has-abc', state.abc && state.mode === 'keys');
  panel.classList.toggle('has-more', state.more && state.mode !== 'type');
  bar.classList.toggle('fk-clear', state.abc && state.mode === 'keys');
  panel.querySelector('.fk-more').innerHTML = Object.entries(chords()).filter(([, chord]) => chord?.[2])
    .map(([name, chord]) => key('data-act', name, chord[2])).join('');
  drawKeys();
  drawHeld();
  setTyped(state.typed);
  document.body.style.setProperty('--fk-height', `${bar.offsetHeight}px`);
  dispatchEvent(new Event('resize')); // TailRemote measures its key bar then
}

function drawHeld() {
  const lit = { more: state.more, abc: state.abc || state.mode === 'native', ctrl: isHeld('ctrl'), alt: isHeld('alt'), win: isHeld('win') };
  for (const [name, on] of Object.entries(lit)) {
    const button = panel.querySelector(`.fk-strip [data-act="${name}"]`);
    if (button.getAttribute('aria-pressed') !== String(on)) button.setAttribute('aria-pressed', String(on));
  }
  if (!isMac()) return;
  for (const name of ['ctrl', 'alt', 'win']) {
    const button = panel.querySelector(`.fk-strip [data-act="${name}"]`);
    // Writing the same text again would set off the observer below again, forever.
    if (button.textContent !== NATIVE.mac[name]) button.textContent = NATIVE.mac[name];
  }
}

/** TailRemote empties its bar each time it opens. */
function mount() {
  if (bar.hidden || panel?.parentNode === bar || !native(labels().paste) || !modButton('ctrl') || !native(NAMED.hide)) return;
  if (!panel) build();
  bar.append(panel);
  draw();
}

// MARK: Touches

let repeat = 0;
let handled = false; // this touch already did its work on the way down

function stopRepeat() {
  clearTimeout(repeat);
}

/** Letters and the like answer at once. The rest wait for the tap, which iOS needs before it allows a paste or a keyboard. */
function onDown(e) {
  handled = false;
  const button = e.target.closest('button');
  if (!button) return;
  e.preventDefault();
  const { act: name, char } = button.dataset;
  stopRepeat();
  if (char) sendCharacter(char);
  else if (REPEATS.has(name)) {
    const again = (wait) => { repeat = setTimeout(() => { act(name); again(60); }, wait); };
    act(name);
    again(420);
  } else if (['space', 'enter', 'shift'].includes(name)) act(name);
  else return;
  handled = true;
}

function onClick(e) {
  const button = e.target.closest('button');
  if (!button) return;
  const done = handled && e.detail !== 0; // 0: VoiceOver or a keyboard
  handled = false;
  if (done) return;
  if (button.dataset.char) sendCharacter(button.dataset.char);
  else act(button.dataset.act);
}

const ready = Boolean(stage && bar && field && opener && !/Android/i.test(navigator.userAgent));

/** Shows every shortcut without a keyboard, to reach with one thumb. Null where TailRemote's own rows show instead. */
export const openShortcuts = ready ? () => {
  state.more = true;
  open();
} : null;

if (ready) {
  document.addEventListener('click', (e) => {
    if (!opener.contains(e.target) || isTall()) return;
    e.stopImmediatePropagation();
    open();
  }, true);
  document.addEventListener('focus', (e) => {
    if (e.target !== field || !e.isTrusted) return;
    state.open = true;
    state.mode = 'native';
    state.abc = false;
    if (panel?.parentNode === bar) draw();
  }, true);
  document.addEventListener('blur', (e) => {
    if (e.target === field && handingOver) e.stopImmediatePropagation();
  }, true);

  document.addEventListener('beforeinput', noteEdit, true);
  document.addEventListener('input', (e) => { if (e.target === field && !e.isComposing && !e.fleetSecret) noteText(); }, true);
  document.addEventListener('compositionend', (e) => { if (e.target === field) setTimeout(noteText); }, true);

  // A tap on the picture is a click, most likely somewhere else to type.
  let down = null;
  stage.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, at: e.timeStamp }; }, true);
  stage.addEventListener('pointerup', (e) => {
    if (down && e.timeStamp - down.at < 300 && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 10) setTyped('');
  }, true);

  new MutationObserver(() => {
    if (!bar.hidden) {
      mount();
      if (panel?.parentNode === bar) drawHeld();
    } else if (state.open) {
      // TailRemote hides its bar when the iPhone's keyboard goes away, also when it was only for the box.
      if (state.mode === 'native') close();
      else open();
    }
  }).observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-pressed'] });
}
