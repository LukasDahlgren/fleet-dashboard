// Turns the phone into a trackpad for the machine: a dark surface over the picture, for when you look at the machine's
// own display. It only sends mouse and wheel events to TailRemote's stage while it is on. Off, it leaves touches alone.
//
// The first half is plain math with no page in it, which tests/screen-trackpad.test.mjs runs in Node.

// MARK: Pointer math

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/** Keeps a point inside { left, top, width, height }. The far edges themselves count as outside to TailRemote. */
export function clampPoint({ x, y }, { left, top, width, height }) {
  return { x: clamp(x, left, left + Math.max(0, width - 0.01)), y: clamp(y, top, top + Math.max(0, height - 0.01)) };
}

/** The part of the picture that is on the stage. TailRemote ignores clicks in the black bars around it. */
export function visiblePart(stage, picture) {
  const left = Math.max(stage.left, picture.left);
  const top = Math.max(stage.top, picture.top);
  const width = Math.min(stage.left + stage.width, picture.left + picture.width) - left;
  const height = Math.min(stage.top + stage.height, picture.top + picture.height) - top;
  return width > 0 && height > 0 ? { left, top, width, height } : { left: stage.left, top: stage.top, width: stage.width, height: stage.height };
}

/** The same spot on the picture after it moved or changed size, such as when the phone turns or the keyboard opens. */
export function carryPoint({ x, y }, from, to) {
  if (!from?.width || !from.height) return { x: to.left + to.width / 2, y: to.top + to.height / 2 };
  return { x: to.left + (x - from.left) / from.width * to.width, y: to.top + (y - from.top) / from.height * to.height };
}

const SLOW = 0.1; // finger speeds, in px per ms
const FAST = 1.6;
/** How far the pointer goes per px of finger: precise when slow, across the whole display in one swipe when fast. */
export function pointerGain(speed) {
  if (!Number.isFinite(speed)) return 0.8;
  const t = clamp((speed - SLOW) / (FAST - SLOW), 0, 1);
  return 0.8 + 2.4 * t * t * (3 - 2 * t);
}

/** Keys that show every window: Mission Control on a Mac, Task View on Windows. */
export function overviewKeys(platform) {
  return platform === 'windows' ? ['MetaLeft', 'Tab'] : ['ControlLeft', 'ArrowUp'];
}

// MARK: Gestures

export const TAP_MS = 280; // longer than this isn't a tap
export const AGAIN_MS = 220; // how long a tap waits for a second one
const PAUSE_MS = 80; // a finger that rested this long starts slow again
const MOVE_PX = 4;
const PAIR_PX = 8;
const SWIPE_PX = 50;
const SCROLL_GAIN = 1.6;
const GLIDE_MIN = 0.14; // px per ms
const GLIDE_MAX = 2.8;
const GLIDE_DECAY = 0.0055; // per ms

const middle = (touches) => ({
  x: touches.reduce((sum, p) => sum + p.x, 0) / touches.length,
  y: touches.reduce((sum, p) => sum + p.y, 0) / touches.length,
});

/**
 * Turns touches into actions. down, move and up take every finger on the surface as [{ x, y }] and the time in ms, and
 * return a list of { type }: move { dx, dy }, press and release { button, count }, scroll { dx, dy } and overview.
 * Call tick(time) on every frame while busy() is true.
 *
 * A tap presses at once but lets go AGAIN_MS later, unless a second touch takes over and drags. Clicking first and pressing
 * again would make every drag a double-click, which maximizes a window on Windows.
 */
export function createGestures() {
  let fingers = 0;
  let most = 0; // fingers in this gesture
  let kind = ''; // '' until it is clear, then move, drag, scroll, swipe or done
  let start = null;
  let last = null;
  let startedAt = 0;
  let movedAt = 0;
  let speed = 0;
  let caught = false; // the touch only stopped a glide
  let held = null; // the left button: { count, until }. until is null while a finger keeps it down
  let flow = { x: 0, y: 0 }; // scrolling speed
  let glide = null;

  const release = (out) => {
    if (held) out.push({ type: 'release', button: 0, count: held.count });
    held = null;
  };
  const anchor = (touches, time) => {
    fingers = touches.length;
    if (!fingers) return;
    last = middle(touches);
    if (!kind) start = last;
    movedAt = time;
    speed = 0;
  };

  function down(touches, time) {
    const out = [];
    if (!fingers) {
      if (held && held.until <= time) release(out);
      caught = Boolean(glide);
      glide = null;
      kind = '';
      most = 0;
      startedAt = time;
      flow = { x: 0, y: 0 };
      if (held) held.until = null;
    }
    if (touches.length > 1 && kind !== 'drag') {
      release(out);
      // Fingers rarely land together, so the first one may already have moved.
      if (kind === 'move' || (kind === 'scroll' && touches.length > 2)) kind = '';
      if (kind === '' && time - startedAt > TAP_MS) caught = true;
    }
    most = Math.max(most, touches.length);
    anchor(touches, time);
    return out;
  }

  function move(touches, time) {
    const out = [];
    if (!fingers || kind === 'done') return out;
    if (touches.length !== fingers) {
      anchor(touches, time);
      return out;
    }
    const at = middle(touches);
    if (!kind) {
      if (Math.hypot(at.x - start.x, at.y - start.y) < (fingers === 1 ? MOVE_PX : PAIR_PX)) return out;
      if (fingers < most) kind = 'done';
      else kind = fingers > 2 ? 'swipe' : fingers === 2 ? 'scroll' : held ? 'drag' : 'move';
      last = at;
      movedAt = time;
      return out;
    }
    const dx = at.x - last.x;
    const dy = at.y - last.y;
    const took = time - movedAt;
    const ms = clamp(took, 4, PAUSE_MS);
    if (kind === 'move' || kind === 'drag') {
      if (!dx && !dy) return out;
      const now = Math.hypot(dx, dy) / ms;
      speed = took > PAUSE_MS ? 0 : speed ? speed * 0.5 + now * 0.5 : now;
      const gain = pointerGain(speed);
      out.push({ type: 'move', dx: dx * gain, dy: dy * gain });
    } else if (kind === 'scroll') {
      if (!dx && !dy) return out;
      flow = { x: flow.x * 0.5 + dx / ms * 0.5, y: flow.y * 0.5 + dy / ms * 0.5 };
      out.push({ type: 'scroll', dx: -dx * SCROLL_GAIN, dy: -dy * SCROLL_GAIN });
    } else if (kind === 'swipe') {
      const up = start.y - at.y;
      if (up >= SWIPE_PX && up > Math.abs(at.x - start.x) * 1.2) {
        kind = 'done';
        out.push({ type: 'overview' });
      }
    }
    last = at;
    movedAt = time;
    return out;
  }

  function up(touches, time) {
    const out = [];
    if (!fingers) return out;
    if (kind === 'scroll') {
      const fastest = Math.hypot(flow.x, flow.y);
      if (fastest >= GLIDE_MIN && time - movedAt <= 65) {
        const fit = Math.min(1, GLIDE_MAX / fastest);
        glide = { x: flow.x * fit, y: flow.y * fit, at: time };
      }
      kind = 'done'; // the finger still down doesn't move the pointer
    }
    if (touches.length) {
      anchor(touches, time);
      return out;
    }
    fingers = 0;
    const tap = !kind && !caught && time - startedAt <= TAP_MS;
    if (tap && most === 1) {
      const count = held ? Math.min(3, held.count + 1) : 1;
      release(out);
      held = { count, until: time + AGAIN_MS };
      out.push({ type: 'press', button: 0, count });
      return out;
    }
    release(out);
    if (tap && most === 2) out.push({ type: 'press', button: 2, count: 1 }, { type: 'release', button: 2, count: 1 });
    return out;
  }

  /** Lets go of everything, when the phone takes the touch away or the trackpad closes. */
  function cancel() {
    const out = [];
    release(out);
    fingers = 0;
    kind = 'done';
    glide = null;
    return out;
  }

  function tick(time) {
    const out = [];
    if (held && held.until !== null && time >= held.until) release(out);
    if (glide) {
      const ms = clamp(time - glide.at, 0, 50);
      const left = Math.exp(-GLIDE_DECAY * ms);
      const reach = (1 - left) / GLIDE_DECAY * SCROLL_GAIN;
      if (ms) out.push({ type: 'scroll', dx: -glide.x * reach, dy: -glide.y * reach });
      glide = { x: glide.x * left, y: glide.y * left, at: time };
      if (Math.hypot(glide.x, glide.y) < 0.02) glide = null;
    }
    return out;
  }

  return {
    down, move, up, cancel, tick,
    busy: () => Boolean(glide || (held && held.until !== null)),
    dragging: () => fingers > 0 && kind === 'drag',
  };
}

// MARK: The page

const TRAVEL = 1000; // a px of finger is 1/1000 of the picture's width, however large the phone shows it
const BUTTON_BITS = [1, 4, 2];

const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Adds the trackpad to the page, off. `field` is TailRemote's hidden text field, and `overview` shows every window. */
export function createTrackpad({ stage, picture, field, machine = '', overview, onChange = () => {} }) {
  const pad = document.createElement('section');
  pad.className = 'fleet-pad';
  pad.hidden = true;
  pad.setAttribute('aria-label', 'Trackpad');
  pad.innerHTML = `<div class="fp-surface"><i class="fp-glow"></i>
    <div class="fp-guide">${machine ? `<b>${escapeHtml(machine)}</b>` : ''}<p>Move with one finger. Tap to click. Scroll or right-click with two.</p></div></div>
    <button type="button" class="fp-exit"><svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5"/><path d="M5.5 13.75h5M8 11v2.75"/></svg>Show Screen</button>`;
  // Before the connecting screen, which stays on top of it.
  stage.after(pad);
  const surface = pad.querySelector('.fp-surface');

  const gestures = createGestures();
  let point = null; // where the pointer is on this page
  let pictureAt = null; // where the picture was then
  let buttons = 0;
  let frame = 0;
  let finger = { x: 0, y: 0 };

  const place = () => {
    const now = picture.getBoundingClientRect();
    const bounds = visiblePart(stage.getBoundingClientRect(), now);
    point = clampPoint(point ? carryPoint(point, pictureAt, now) : carryPoint({}, null, bounds), bounds);
    pictureAt = now;
    return bounds;
  };

  // TailRemote's own mouse buttons move the pointer too, and it draws the result here.
  const findPointer = () => {
    const cursor = document.getElementById('touchCursor');
    const drawn = cursor && !cursor.hidden && /translate3d\((-?[\d.]+)px, *(-?[\d.]+)px/.exec(cursor.style.transform);
    if (!drawn) return;
    const { left, top } = stage.getBoundingClientRect();
    point = { x: left + Number(drawn[1]), y: top + Number(drawn[2]) };
    pictureAt = picture.getBoundingClientRect();
  };

  // Its left or right button may be held with another finger. Leaving that out of an event would let go of it.
  const heldButtons = () => [...document.querySelectorAll('#mouseDock .mouseKey.held')]
    .reduce((bits, key) => bits | (BUTTON_BITS[key.dataset.mouseBtn] ?? 0), buttons);

  function send(Type, type, init = {}) {
    const event = new Type(type, {
      bubbles: true, cancelable: true, composed: true, view: window, clientX: point.x, clientY: point.y, buttons: heldButtons(), ...init,
    });
    // Some browsers round these, and a px here is several on the machine.
    Object.defineProperties(event, { clientX: { value: point.x }, clientY: { value: point.y } });
    stage.dispatchEvent(event);
  }
  // Not 'mouse': TailRemote would take that for a real one and hide its pointer.
  const sendBoth = (name, init) => {
    send(PointerEvent, `pointer${name}`, { pointerId: 1, pointerType: 'touch', isPrimary: true, ...init });
    send(MouseEvent, `mouse${name}`, init);
  };

  /** TailRemote focuses the picture on a click, which would close the iPhone's keyboard. */
  function keepingKeyboard(work) {
    if (!field || document.activeElement !== field) return work();
    stage.focus = () => {};
    try { work(); } finally { delete stage.focus; }
  }

  const DO = {
    move({ dx, dy }) {
      const bounds = place();
      const scale = pictureAt.width / TRAVEL;
      point = clampPoint({ x: point.x + dx * scale, y: point.y + dy * scale }, bounds);
      sendBoth('move', { button: 0 });
    },
    press({ button, count }) {
      place();
      buttons |= BUTTON_BITS[button];
      keepingKeyboard(() => sendBoth('down', { button, detail: count }));
      ripple(button ? 'is-right' : '');
    },
    release({ button, count }) {
      place();
      buttons &= ~BUTTON_BITS[button];
      sendBoth('up', { button, detail: count });
      if (button) send(MouseEvent, 'contextmenu', { button });
      else send(MouseEvent, 'click', { button, detail: count });
    },
    scroll({ dx, dy }) {
      place();
      send(WheelEvent, 'wheel', { deltaX: dx, deltaY: dy, deltaMode: 0 });
    },
    overview() {
      ripple('is-wide');
      overview();
    },
  };

  function ripple(cls) {
    const ring = document.createElement('i');
    ring.className = `fp-ripple ${cls}`;
    ring.style.translate = `${finger.x}px ${finger.y}px`;
    ring.addEventListener('animationend', () => ring.remove());
    surface.append(ring);
  }

  function run(actions) {
    for (const action of actions) DO[action.type](action);
    surface.classList.toggle('is-dragging', gestures.dragging());
    if (gestures.busy() && !frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        run(gestures.tick(performance.now()));
      });
    }
  }

  function onTouch(e) {
    e.preventDefault(); // or the phone sends its own mouse events afterwards
    e.stopPropagation();
    const now = performance.now();
    const touches = [...e.targetTouches].map((t) => ({ x: t.clientX, y: t.clientY }));
    if (touches.length) {
      const { left, top } = surface.getBoundingClientRect();
      const at = middle(touches);
      finger = { x: at.x - left, y: at.y - top };
      surface.style.setProperty('--x', `${finger.x}px`);
      surface.style.setProperty('--y', `${finger.y}px`);
    }
    surface.classList.toggle('is-touched', touches.length > 0);
    if (e.type === 'touchstart') {
      if (touches.length === e.changedTouches.length && !buttons) findPointer();
      run(gestures.down(touches, now));
    } else if (e.type === 'touchmove') run(gestures.move(touches, now));
    else if (e.type === 'touchend') run(gestures.up(touches, now));
    else run(gestures.cancel());
  }
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) surface.addEventListener(type, onTouch, { passive: false });

  // Where the picture was last touched, for when TailRemote draws no pointer.
  stage.addEventListener('pointerdown', (e) => {
    if (!e.isTrusted) return;
    point = { x: e.clientX, y: e.clientY };
    pictureAt = picture.getBoundingClientRect();
  }, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden) run(gestures.cancel()); });

  /** Zoomed in, the pointer couldn't leave the part of the picture that shows. A far larger stage makes TailRemote zoom out. */
  function zoomOut() {
    const box = stage.getBoundingClientRect();
    const now = picture.getBoundingClientRect();
    if (now.width <= box.width + 1 && now.height <= box.height + 1) return;
    const before = stage.style.cssText;
    stage.style.cssText += ';inset:auto;left:0;top:0;width:2000vw;height:2000vh';
    dispatchEvent(new Event('resize'));
    stage.style.cssText = before;
    dispatchEvent(new Event('resize'));
  }

  function set(on) {
    if (on === !pad.hidden) return;
    if (on) {
      findPointer();
      const spot = point && carryPoint(point, pictureAt, { left: 0, top: 0, width: 1, height: 1 });
      zoomOut();
      if (spot) {
        pictureAt = picture.getBoundingClientRect();
        point = carryPoint(spot, { left: 0, top: 0, width: 1, height: 1 }, pictureAt);
      }
    } else {
      run(gestures.cancel());
      surface.classList.remove('is-touched');
    }
    pad.hidden = !on;
    document.body.classList.toggle('fleet-trackpad', on);
    onChange(on);
  }
  const exit = pad.querySelector('.fp-exit');
  exit.addEventListener('pointerdown', (e) => e.preventDefault()); // keeps the picture focused
  exit.addEventListener('click', () => set(false));
  return { toggle: () => set(pad.hidden) };
}
