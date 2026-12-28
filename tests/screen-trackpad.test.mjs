import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createScreenProxy } from '../hub/screen-proxy.mjs';
import { AGAIN_MS, TAP_MS, carryPoint, clampPoint, createGestures, overviewKeys, pointerGain, visiblePart } from '../hub/screen-trackpad.js';

const at = (...points) => points.map(([x, y]) => ({ x, y }));
const types = (actions) => actions.map((a) => (a.button === undefined ? a.type : `${a.type} ${a.button}x${a.count}`));
const total = (actions, type) => actions.filter((a) => a.type === type).reduce((sum, a) => ({ dx: sum.dx + a.dx, dy: sum.dy + a.dy }), { dx: 0, dy: 0 });

/** A one-finger tap that lifts at `time` + 60. */
const tap = (g, time, x = 100, y = 100) => [...g.down(at([x, y]), time), ...g.up([], time + 60)];

/** Moves fingers from `from` by [dx, dy] in `steps` of `ms`. */
function slide(g, from, [dx, dy], time, steps = 10, ms = 16) {
  const out = [];
  for (let i = 1; i <= steps; i += 1) out.push(...g.move(at(...from.map(([x, y]) => [x + dx * i / steps, y + dy * i / steps])), time + i * ms));
  return out;
}

test('trackpad: the pointer stays on the part of the picture that shows', () => {
  const box = { left: 10, top: 20, width: 100, height: 50 };
  assert.deepEqual(clampPoint({ x: 60, y: 40 }, box), { x: 60, y: 40 });
  assert.deepEqual(clampPoint({ x: -500, y: -500 }, box), { x: 10, y: 20 });
  const far = clampPoint({ x: 999, y: 999 }, box);
  assert.ok(far.x < 110 && far.x > 109.9 && far.y < 70 && far.y > 69.9, 'just inside the far edges');

  const stage = { left: 0, top: 0, width: 390, height: 700 };
  const wide = { left: 0, top: 240, width: 390, height: 220 };
  assert.deepEqual(visiblePart(stage, wide), wide, 'not the black bars');
  assert.deepEqual(visiblePart(stage, { left: -200, top: 100, width: 800, height: 450 }), { left: 0, top: 100, width: 390, height: 450 }, 'zoomed in');
  assert.deepEqual(visiblePart(stage, { left: 0, top: 0, width: 0, height: 0 }), stage, 'no picture yet');
});

test('trackpad: the pointer starts in the middle and keeps its spot when the picture moves', () => {
  const upright = { left: 0, top: 240, width: 390, height: 220 };
  const sideways = { left: 75, top: 0, width: 694, height: 390 };
  assert.deepEqual(carryPoint({}, null, upright), { x: 195, y: 350 });
  assert.deepEqual(carryPoint({ x: 390, y: 240 }, upright, sideways), { x: 769, y: 0 });
  assert.deepEqual(carryPoint({ x: 195, y: 350 }, upright, sideways), { x: 422, y: 195 });
});

test('trackpad: acceleration is precise when slow, and grows smoothly to a limit', () => {
  assert.equal(pointerGain(0), 0.8);
  assert.equal(pointerGain(NaN), 0.8);
  assert.ok(Math.abs(pointerGain(50) - 3.2) < 1e-9);
  let before = pointerGain(0);
  for (let speed = 0; speed < 3; speed += 0.05) {
    const gain = pointerGain(speed);
    assert.ok(gain >= before && gain - before < 0.2, `no jump at ${speed}`);
    before = gain;
  }

  const swipe = (ms) => {
    const g = createGestures();
    g.down(at([100, 100]), 0);
    return total(slide(g, [[100, 100]], [120, 0], 0, 10, ms), 'move');
  };
  const slow = swipe(60);
  const fast = swipe(8);
  assert.ok(slow.dx > 80 && slow.dx < 120, `slow: ${slow.dx}`);
  assert.ok(fast.dx > slow.dx * 1.8, `the same swipe goes further when fast: ${fast.dx}`);
  assert.equal(fast.dy, 0);
});

test('trackpad: one finger moves without clicking, also after a small wobble', () => {
  const g = createGestures();
  assert.deepEqual(g.down(at([100, 100]), 0), []);
  assert.deepEqual(g.move(at([102, 101]), 16), [], 'a wobble moves nothing');
  const out = slide(g, [[100, 100]], [40, -20], 16);
  assert.deepEqual([...new Set(types(out))], ['move']);
  const { dx, dy } = total(out, 'move');
  assert.ok(dx > 0 && dy < 0);
  assert.deepEqual(g.up([], 200), []);
  assert.equal(g.busy(), false);
});

test('trackpad: a tap clicks, and a long touch does not', () => {
  const g = createGestures();
  assert.deepEqual(types(tap(g, 0)), ['press 0x1']);
  assert.ok(g.busy());
  assert.deepEqual(g.tick(60 + AGAIN_MS - 1), []);
  assert.deepEqual(types(g.tick(60 + AGAIN_MS)), ['release 0x1']);
  assert.equal(g.busy(), false);

  g.down(at([100, 100]), 2000);
  assert.deepEqual(g.up([], 2000 + TAP_MS + 1), []);
});

test('trackpad: two taps double-click, and three triple-click', () => {
  const g = createGestures();
  const out = [...tap(g, 0), ...tap(g, 150), ...tap(g, 300), ...g.tick(1000)];
  assert.deepEqual(types(out), ['press 0x1', 'release 0x1', 'press 0x2', 'release 0x2', 'press 0x3', 'release 0x3']);

  const late = createGestures();
  assert.deepEqual(types([...tap(late, 0), ...tap(late, 60 + AGAIN_MS + 10)]), ['press 0x1', 'release 0x1', 'press 0x1'], 'too late, even without a tick between');
});

test('trackpad: a tap and then a drag holds the button in one single press', () => {
  const g = createGestures();
  const out = [...tap(g, 0), ...g.down(at([100, 100]), 150), ...g.tick(900)];
  assert.deepEqual(types(out), ['press 0x1'], 'held for as long as the finger stays');
  const moved = slide(g, [[100, 100]], [60, 60], 900);
  assert.ok(g.dragging());
  assert.deepEqual([...new Set(types(moved))], ['move']);
  assert.deepEqual(types(g.up([], 1200)), ['release 0x1']);
  assert.equal(g.dragging(), false);
  assert.deepEqual(g.tick(5000), []);

  tap(g, 6000);
  g.down(at([100, 100]), 6150);
  slide(g, [[100, 100]], [60, 0], 6150);
  assert.deepEqual(types(g.cancel()), ['release 0x1'], 'nothing stays held when the phone takes the touch away');
  assert.deepEqual(g.up([], 6400), []);
});

test('trackpad: two fingers tap to right-click, however unevenly they land and lift', () => {
  const g = createGestures();
  const right = ['press 2x1', 'release 2x1'];
  g.down(at([100, 100], [160, 100]), 0);
  assert.deepEqual(types(g.up([], 90)), right);

  const uneven = [...g.down(at([100, 100]), 1000), ...g.down(at([100, 100], [160, 100]), 1030), ...g.move(at([101, 100], [161, 101]), 1050),
    ...g.up(at([160, 100]), 1090), ...g.up([], 1120)];
  assert.deepEqual(types(uneven), right);

  const after = [...tap(g, 2000), ...g.down(at([100, 100], [160, 100]), 2150), ...g.up([], 2220)];
  assert.deepEqual(types(after), ['press 0x1', 'release 0x1', ...right], 'lets go of the left button first');
});

test('trackpad: two fingers scroll both ways and glide to a stop', () => {
  const g = createGestures();
  g.down(at([100, 300], [160, 300]), 0);
  const out = slide(g, [[100, 300], [160, 300]], [-40, -120], 0);
  assert.deepEqual([...new Set(types(out))], ['scroll']);
  const { dx, dy } = total(out, 'scroll');
  assert.ok(dx > 0 && dy > dx, 'the page follows the fingers');

  g.up(at([120, 180]), 165);
  assert.deepEqual(g.move(at([200, 180]), 170), [], 'the finger still down moves nothing');
  g.up([], 180);
  assert.ok(g.busy());
  const glide = [];
  let time = 180;
  while (g.busy() && time < 5000) glide.push(...g.tick(time += 16));
  assert.ok(time < 2500, `stops by itself: ${time}`);
  assert.ok(glide.length > 5 && glide.every((a) => a.type === 'scroll' && a.dy > 0));
  assert.ok(glide.at(-1).dy < glide[0].dy);
});

test('trackpad: a touch stops a glide without clicking, and a rested scroll does not glide', () => {
  const g = createGestures();
  const scroll = (time) => {
    g.down(at([100, 300], [160, 300]), time);
    slide(g, [[100, 300], [160, 300]], [0, -120], time);
  };
  scroll(0);
  g.up([], 165);
  assert.ok(g.busy());
  assert.deepEqual(tap(g, 200), []);
  assert.equal(g.busy(), false);

  scroll(1000);
  g.up([], 1400);
  assert.equal(g.busy(), false);
});

test('trackpad: a second finger turns moving into scrolling', () => {
  const g = createGestures();
  g.down(at([100, 300]), 0);
  assert.ok(slide(g, [[100, 300]], [20, 0], 0).length);
  assert.deepEqual(g.down(at([120, 300], [180, 300]), 170), []);
  assert.deepEqual([...new Set(types(slide(g, [[120, 300], [180, 300]], [0, 60], 170)))], ['scroll']);
});

test('trackpad: three fingers up show every window, once', () => {
  const three = [[80, 400], [140, 400], [200, 400]];
  const swipe = (by) => {
    const g = createGestures();
    const out = [...g.down(at(three[0]), 0), ...g.down(at(...three.slice(0, 2)), 20), ...g.down(at(...three), 40)];
    return types([...out, ...slide(g, three, by, 40), ...g.up([], 300), ...g.tick(1000)]);
  };
  assert.deepEqual(swipe([0, -160]), ['overview']);
  assert.deepEqual(swipe([0, 160]), []);
  assert.deepEqual(swipe([-160, -60]), []);
  assert.deepEqual(swipe([0, -20]), []);

  assert.deepEqual(overviewKeys('macos'), ['ControlLeft', 'ArrowUp']);
  assert.deepEqual(overviewKeys(undefined), ['ControlLeft', 'ArrowUp']);
  assert.deepEqual(overviewKeys('windows'), ['MetaLeft', 'Tab']);
});

test('trackpad: the phone gets its script through the screen proxy, with an ETag', async (t) => {
  const origin = 'https://hub.ts.net:7444';
  const proxy = createScreenProxy({ upstream: 'http://127.0.0.1:1', origin, devices: ['100.64.0.2'], name: 'PC' }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });
  const get = (headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.address().port, path: '/__fleet/trackpad.js', headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }).on('error', reject);
  });

  const phone = { host: 'hub.ts.net:7444', 'x-forwarded-for': '100.64.0.2' };
  const first = await get(phone);
  assert.equal(first.status, 200);
  assert.match(first.headers['content-type'], /^text\/javascript/);
  assert.equal(Number(first.headers['content-length']), Buffer.byteLength(first.text));
  assert.match(first.text, /export function createTrackpad/);
  assert.ok(first.headers.etag);

  const again = await get({ ...phone, 'if-none-match': first.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.headers.etag, first.headers.etag);
  assert.equal(again.text, '');
  assert.equal((await get({ ...phone, 'if-none-match': 'W/"old"' })).status, 200);
  assert.equal((await get({ ...phone, 'x-forwarded-for': '100.64.0.3' })).status, 403);
});
