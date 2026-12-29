// Lumex's remote panel: what this phone may change in Lumex on the PC. Loaded when it is opened from Lumex's page.
// The layout follows Lumex's own menu bar panel (app/native/mac-menu/PopoverView.swift in the Lumex repo).
// Lumex stores every setting and checks every action. This page asks, and shows what Lumex answers.
import { el } from './files-parts.js';

const POLL_MS = 2000;
const POLL_TIMEOUT_MS = 10_000;
/** Longer than the Hub waits for the agent, and the agent for Lumex. */
const ACT_TIMEOUT_MS = 75_000;
/** The arrow keys move the slider one step at a time, so wait for the last one. */
const SLIDER_SETTLE_MS = 400;
/** The far right of the slider is the original, which Lumex stores as 0. */
const SLIDER_MIN = 8;
const SLIDER_ORIGINAL = 201;
const SWITCHES = {
  browser: ['Browser access', 'Watch from any browser'],
  tv: ['TV app and phone remotes', 'On your home network'],
  dlna: ['TV (DLNA)', 'For TVs without the Lumex app'],
};
const ACCESS = [['tailscale', 'Tailscale only', 'Only devices on your Tailscale network'], ['public', 'Public', 'Anyone with the viewer password']];
const RESOLUTIONS = [[0, 'Same as movie'], [1080, '1080p'], [720, '720p']];
const ANSWERS = [['allow-once', 'Allow once'], ['remember', 'Always allow'], ['block', 'Block']];
const PROBLEM_TITLES = {
  asleep: "Can't reach the PC",
  closed: 'Lumex is closed',
  outdated: "Can't control Lumex",
  silent: "Lumex isn't answering",
  agent: "Can't reach Lumex",
  hub: 'Hub unreachable',
};

/* ---------- Words ---------- */

export function rateText(bitsPerSecond) {
  const mbps = (Number(bitsPerSecond) || 0) / 1e6;
  if (mbps <= 0) return '0 Mbps';
  if (mbps < 1) return `${Math.round(mbps * 1000)} kbps`;
  return `${mbps >= 100 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
}

export function clockText(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function deliveryText({ delivery, target }) {
  if (delivery === 'transcode') return target ? `Converted video, ${target}` : 'Converted video';
  return delivery === 'remux' ? 'Original video, repackaged for this device' : 'Original file';
}

export function healthText({ health, streams = [] }) {
  if (!health || (!streams.length && !health.driveBitsPerSecond)) return '';
  return `Reading from Drive ${rateText(health.driveBitsPerSecond)}${health.conversions ? ` · ${health.conversions} of ${health.maxConversions} conversions in use` : ''}`;
}

const limitText = (mbps) => mbps ? `${mbps} Mbps` : 'Original';
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const btn = (cls, text, click) => el('button', { type: 'button', class: cls, text, on: { click } });

/** Keeps the rows that are still there, so a refresh never moves a button from under a finger. */
function syncRows(list, items, keyOf, create, update) {
  const old = new Map([...list.children].map((row) => [row.dataset.key, row]));
  const rows = items.map((item) => {
    const key = String(keyOf(item));
    const row = old.get(key) || create(item);
    row.dataset.key = key;
    update(row, item);
    return row;
  });
  for (const row of [...list.children]) if (!rows.includes(row)) row.remove();
  rows.forEach((row, i) => { if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null); });
}

/* ---------- The panel ---------- */

let current = null; // { close } while it is open

function createPanel({ serviceId, name, machineName }) {
  const url = `/api/services/${encodeURIComponent(serviceId)}/panel`;
  const closed = new AbortController();
  const inFlight = new Map(); // control -> the action on its way. Until it is answered the control shows what was asked for.
  let state = null;           // Lumex's last answer
  let problem = null;         // { reason, error } while there is no answer to show
  let error = '';             // why the last action failed
  let draft = null;           // { mbps, timer, ready } while the slider is moved but not sent
  let askPublic = false;
  let epoch = 0;              // an answer to a question asked before the last change is out of date
  let missed = 0;
  let timer = 0;

  async function request(options, timeoutMs) {
    let res;
    try {
      res = await fetch(url, { cache: 'no-store', ...options, signal: AbortSignal.any([closed.signal, AbortSignal.timeout(timeoutMs)]) });
    } catch (err) {
      if (closed.signal.aborted) throw err;
      return { ok: false, reason: 'hub', error: "Fleet's Hub isn't answering. Check that Tailscale is on." };
    }
    const data = await res.json().catch(() => null);
    return typeof data?.ok === 'boolean' ? data : { ok: false, reason: 'hub', error: data?.error || `The Hub answered with an error (${res.status}).` };
  }

  async function poll() {
    clearTimeout(timer);
    const asked = epoch;
    const answer = document.hidden ? null : await request({}, POLL_TIMEOUT_MS).catch(() => null);
    if (closed.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(poll, POLL_MS);
    if (!answer || asked !== epoch || inFlight.size) return;
    // One lost answer is a blink of the phone's wifi. The controls stay unless it happens again.
    if (answer.ok) missed = 0;
    else if (answer.reason === 'hub' && state && !problem && ++missed < 2) return;
    take(answer);
  }

  function take(answer) {
    if (answer.state) { state = answer.state; problem = null; }
    else if (answer.reason) { problem = answer; error = ''; askPublic = false; dropDraft(); }
    render();
  }

  async function act(control, action) {
    if (inFlight.has(control)) return;
    inFlight.set(control, action);
    epoch += 1;
    error = '';
    render();
    const answer = await request({
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' }, body: JSON.stringify(action),
    }, ACT_TIMEOUT_MS).catch(() => null);
    if (!answer) return; // closed
    epoch += 1;
    inFlight.delete(control);
    // Without a reason the action itself failed, so the controls stay and say why.
    if (!answer.ok) error = answer.error || 'That did not work.';
    else if (answer.message) error = answer.message; // done, with something to know about
    if (answer.reason === 'hub') render();
    else take(answer);
    sendDraft();
    if (!inFlight.size) void poll();
  }

  /* ----- Limit ----- */

  function dropDraft() {
    clearTimeout(draft?.timer);
    draft = null;
  }
  const setLimit = (maxBitrateMbps, maxResolution) => void act('limit', { type: 'set-limit', maxBitrateMbps, maxResolution });

  /** Sends where the slider was left. While an earlier change is on its way it waits, and act() calls this again. */
  function sendDraft() {
    if (!draft?.ready || inFlight.has('limit') || !state?.limit) return;
    const { mbps } = draft;
    dropDraft();
    if (mbps === state.limit.maxBitrateMbps) render();
    else setLimit(mbps, state.limit.maxResolution);
  }

  /* ----- Parts ----- */

  const switches = Object.fromEntries(Object.entries(SWITCHES).map(([key, [label]]) => {
    const hint = el('span', { class: 'lp-sub' });
    const node = el('button', {
      type: 'button', class: 'lp-switch', role: 'switch',
      on: { click: () => { if (state && !state.switches[key].busy) void act(`switch:${key}`, { type: 'switch', name: key, on: !state.switches[key].on }); } },
    }, el('span', { class: 'lp-grow' }, el('span', { class: 'lp-name', text: label }), hint), el('span', { class: 'switch', 'aria-hidden': 'true' }));
    return [key, { node, hint }];
  }));

  const radios = (label, choices, pick) => {
    const nodes = choices.map(([value, text]) => {
      const node = btn('seg-btn', text, () => pick(value));
      node.setAttribute('role', 'radio');
      return node;
    });
    const group = el('div', { class: 'seg', role: 'radiogroup', 'aria-label': label }, ...nodes);
    group.style.setProperty('--seg-n', String(choices.length));
    group.show = (value, busy) => nodes.forEach((node, i) => {
      node.setAttribute('aria-checked', String(choices[i][0] === value));
      node.disabled = busy;
    });
    return group;
  };

  const access = radios('Who can connect', ACCESS, (mode) => {
    if (mode === state?.accessMode) askPublic = false;
    else if (mode === 'public') askPublic = true;
    else { askPublic = false; void act('access', { type: 'set-access-mode', mode }); }
    render();
  });
  const confirm = el('div', { class: 'lp-confirm', role: 'alert' },
    el('p', { text: 'Make browser access public? Anyone on the internet with the viewer password can then connect.' }),
    el('div', { class: 'lp-buttons' },
      btn('btn', 'Cancel', () => { askPublic = false; render(); }),
      btn('btn btn-danger', 'Make public', () => { askPublic = false; void act('access', { type: 'set-access-mode', mode: 'public' }); })));

  const slider = el('input', { type: 'range', id: 'lpLimit', class: 'lp-range', min: String(SLIDER_MIN), max: String(SLIDER_ORIGINAL), step: '1' });
  slider.addEventListener('input', () => {
    clearTimeout(draft?.timer);
    const value = Number(slider.value);
    draft = { mbps: value >= SLIDER_ORIGINAL ? 0 : value };
    render();
  });
  slider.addEventListener('change', () => {
    if (!draft) return;
    const mine = draft;
    clearTimeout(mine.timer);
    mine.timer = setTimeout(() => { mine.ready = true; if (draft === mine) sendDraft(); }, SLIDER_SETTLE_MS);
  });
  const limitValue = el('output', { class: 'lp-mono', for: 'lpLimit' });
  const resolution = radios('Max resolution', RESOLUTIONS, (value) => {
    const shown = inFlight.get('limit') ?? state?.limit;
    if (!shown || value === shown.maxResolution) return;
    const mbps = draft?.mbps ?? shown.maxBitrateMbps;
    dropDraft(); // it goes along with this
    setLimit(mbps, value);
  });
  const limitNote = el('p', { class: 'lp-note' });
  const scale = [[8, '8'], [50, '50'], [100, '100'], [SLIDER_ORIGINAL, 'Original']].map(([at, text]) => {
    const mark = el('span', { text });
    mark.style.setProperty('--at', String((at - SLIDER_MIN) / (SLIDER_ORIGINAL - SLIDER_MIN)));
    return mark;
  });
  const limit = el('div', { class: 'lp-limit' },
    el('div', { class: 'lp-line' }, el('label', { htmlFor: 'lpLimit', class: 'lp-name', text: 'Max bitrate for TVs' }), limitValue),
    slider, el('div', { class: 'lp-scale', 'aria-hidden': 'true' }, ...scale),
    resolution, limitNote);

  const pending = el('section', { class: 'lp-section', 'aria-label': 'TVs asking to connect' });
  const streams = el('div');
  const streamsMeta = el('span', { class: 'lp-mono' });
  const streamsHead = el('div', { class: 'lp-line lp-head' }, el('h3', { text: 'Watching now' }), streamsMeta);
  const nobody = el('p', { class: 'lp-empty', text: 'Nobody is watching right now.' });
  const health = el('p', { class: 'lp-mono lp-health' });
  const errorBox = el('p', { class: 'lp-error', role: 'alert' });
  const controls = el('div', { class: 'lp-controls' },
    pending,
    el('section', { class: 'lp-section', 'aria-label': 'Browser access' }, switches.browser.node, access, confirm),
    el('section', { class: 'lp-section', 'aria-label': 'Watching now' }, streamsHead, streams, nobody, health),
    el('section', { class: 'lp-section', 'aria-label': 'TV and phone' },
      el('div', { class: 'lp-line lp-head' }, el('h3', { text: 'TV and phone' })),
      switches.tv.node, switches.dlna.node, limit));
  const problemTitle = el('strong');
  const problemText = el('p');
  const problemBox = el('section', { class: 'lp-problem', role: 'status' }, problemTitle, problemText);
  const waiting = el('section', { class: 'lp-problem', role: 'status' }, el('span', { class: 'spin', 'aria-hidden': 'true' }), el('p', { text: 'Asking Lumex…' }));

  const panel = el('div', { class: 'lp-panel', tabIndex: -1, autofocus: true },
    el('header', { class: 'lp-top' },
      el('div', { class: 'lp-grow' }, el('h2', { id: 'lpTitle', text: name }), el('p', { class: 'lp-sub', text: `Controls for ${machineName}` })),
      btn('btn', 'Done', () => close())),
    el('div', { class: 'lp-scroll' }, waiting, problemBox, controls),
    errorBox);
  const dialog = el('dialog', { class: 'lp', 'aria-labelledby': 'lpTitle' }, panel);

  /* ----- Rows ----- */

  function createTv(tv) {
    const buttons = ANSWERS.map(([decision, label]) => {
      const node = btn(`btn${decision === 'block' ? ' btn-danger' : ''}`, label, () => void act(`tv:${tv.ip}`, { type: 'answer-tv', ip: tv.ip, decision }));
      node.setAttribute('aria-label', `${label}: ${tv.name}`);
      return node;
    });
    const title = el('div', { class: 'lp-title' });
    const row = el('article', { class: 'lp-row' }, title, el('div', { class: 'lp-mono', text: tv.ip }), el('div', { class: 'lp-buttons' }, ...buttons));
    row.parts = { title, buttons };
    return row;
  }
  function updateTv(row, tv) {
    setText(row.parts.title, `${tv.name} wants to connect`);
    const asked = inFlight.get(`tv:${tv.ip}`);
    row.parts.buttons.forEach((node, i) => {
      node.disabled = Boolean(asked);
      node.classList.toggle('is-asked', asked?.decision === ANSWERS[i][0]);
    });
  }

  function createStream(s) {
    const parts = {
      title: el('div', { class: 'lp-title lp-grow' }), sub: el('div', { class: 'lp-sub' }), delivery: el('div', { class: 'lp-sub' }),
      poster: el('img', { class: 'lp-poster', alt: '', hidden: true, decoding: 'async', referrerPolicy: 'no-referrer' }),
      movie: el('dd'), hdr: el('dd'), rate: el('dd'), fill: el('span'),
    };
    parts.poster.onload = () => { parts.poster.hidden = false; };
    parts.poster.onerror = () => { parts.poster.hidden = true; };
    // Lumex can stop browser streams one by one. A TV is stopped on the TV.
    parts.stop = s.playbackId && btn('btn', 'Stop', () => void act(`stop:${s.playbackId}`, { type: 'stop-stream', playbackId: s.playbackId }));
    parts.stop?.setAttribute('aria-label', `Stop ${s.title}`);
    parts.bar = el('div', { class: 'lp-progress' }, parts.fill);
    const spec = (label, value) => el('div', {}, el('dt', { text: label }), value);
    const row = el('article', { class: 'lp-row lp-stream' }, parts.poster, el('div', { class: 'lp-grow' },
      el('div', { class: 'lp-line' }, parts.title, parts.stop), parts.sub,
      el('dl', { class: 'lp-specs' }, spec('Movie', parts.movie), spec('HDR', parts.hdr), spec('Sending', parts.rate)),
      parts.delivery, parts.bar));
    row.parts = parts;
    return row;
  }
  function updateStream({ parts }, s) {
    const hasTime = s.durationSec > 0 && typeof s.positionSec === 'number';
    setText(parts.title, s.title);
    setText(parts.sub, [s.device, s.status, hasTime && `${clockText(s.positionSec)} of ${clockText(s.durationSec)}`].filter(Boolean).join(' · '));
    // These describe the original movie, as in Lumex's own panel.
    setText(parts.movie, s.resolution || 'Unknown');
    setText(parts.hdr, s.hdr || (s.resolution ? 'No' : 'Unknown'));
    setText(parts.rate, rateText(s.bitsPerSecond));
    setText(parts.delivery, deliveryText(s));
    parts.bar.hidden = !hasTime;
    if (hasTime) parts.fill.style.width = `${Math.min(100, (s.positionSec / s.durationSec) * 100)}%`;
    if (parts.stop) parts.stop.disabled = inFlight.has(`stop:${s.playbackId}`);
    if (/^https:\/\//.test(s.posterUrl || '') && parts.poster.src !== s.posterUrl) parts.poster.src = s.posterUrl;
  }

  /* ----- Drawing ----- */

  function render() {
    if (closed.signal.aborted) return;
    waiting.hidden = Boolean(state || problem);
    problemBox.hidden = !problem;
    if (problem) {
      setText(problemTitle, PROBLEM_TITLES[problem.reason] || "Can't reach Lumex");
      setText(problemText, problem.error || '');
    }
    controls.hidden = !state || Boolean(problem);
    const failed = !controls.hidden && (error || Object.values(state.switches).map((s) => s.error).find(Boolean));
    errorBox.hidden = !failed;
    setText(errorBox, failed || '');
    if (controls.hidden) return;

    const on = {};
    const mode = inFlight.get('access')?.mode ?? state.accessMode;
    const hints = {
      browser: ACCESS.find(([id]) => id === mode)?.[2],
      tv: state.pairingCode && `Pairing code ${state.pairingCode}`,
    };
    for (const [key, { node, hint }] of Object.entries(switches)) {
      const asked = inFlight.get(`switch:${key}`);
      on[key] = asked ? asked.on : state.switches[key].on;
      const busy = Boolean(asked) || state.switches[key].busy;
      node.setAttribute('aria-checked', String(on[key]));
      node.setAttribute('aria-busy', String(busy));
      setText(hint, (key !== 'tv' || on.tv) && hints[key] || SWITCHES[key][1]);
      hint.classList.toggle('is-code', key === 'tv' && on.tv && Boolean(state.pairingCode));
    }

    access.hidden = !mode;
    access.show(mode, inFlight.has('access'));
    confirm.hidden = !askPublic || !mode || mode === 'public';

    pending.hidden = !state.pending?.length;
    syncRows(pending, state.pending || [], (tv) => tv.ip, createTv, updateTv);

    const list = state.streams || [];
    streamsHead.hidden = !list.length;
    nobody.hidden = list.length > 0;
    setText(streamsMeta, `${list.length === 1 ? '1 stream' : `${list.length} streams`} · ${rateText(state.bitsPerSecond)}`);
    syncRows(streams, list, (s) => s.id, createStream, updateStream);
    const healthLine = healthText(state);
    health.hidden = !healthLine;
    setText(health, healthLine);

    limit.hidden = !state.limit || !(on.tv || on.dlna);
    if (limit.hidden) return dropDraft();
    const asked = inFlight.get('limit');
    const shown = asked ?? state.limit;
    const mbps = draft?.mbps ?? shown.maxBitrateMbps;
    if (!draft) slider.value = String(mbps || SLIDER_ORIGINAL);
    slider.setAttribute('aria-valuetext', limitText(mbps));
    slider.style.setProperty('--at', String((Number(slider.value) - SLIDER_MIN) / (SLIDER_ORIGINAL - SLIDER_MIN)));
    setText(limitValue, limitText(mbps));
    limit.setAttribute('aria-busy', String(Boolean(asked)));
    resolution.show(shown.maxResolution, Boolean(asked));
    // Lumex reads the limit when a TV asks for the movie, so what is on its way to the TV stays as it is.
    const onTv = list.some((s) => s.source !== 'browser');
    setText(limitNote, `${onTv ? "What's playing on the TV keeps its quality" : 'A movie already playing on a TV keeps its quality'} until you stop it and start it again there. The TV app and browsers set to Auto follow the limit too.`);
    limitNote.classList.toggle('is-now', onTv);
  }

  /* ----- Window ----- */

  function close() {
    if (closed.signal.aborted) return;
    // Leaving right after moving the slider still means it. The Hub finishes the request on its own.
    if (draft && state?.limit && !inFlight.has('limit') && draft.mbps !== state.limit.maxBitrateMbps) {
      const body = JSON.stringify({ type: 'set-limit', maxBitrateMbps: draft.mbps, maxResolution: state.limit.maxResolution });
      void fetch(url, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Fleet-Action': '1' }, body }).catch(() => {});
    }
    closed.abort();
    current = null;
    clearTimeout(timer);
    dropDraft();
    if (dialog.open) dialog.close();
    dialog.remove();
  }

  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
  dialog.addEventListener('close', () => close());
  // Fleet listens on the whole page for shortcuts and clicks. None of that is meant for it here.
  for (const type of ['keydown', 'paste', 'click', 'input', 'change']) dialog.addEventListener(type, (e) => e.stopPropagation());
  window.addEventListener('hashchange', close, { signal: closed.signal }); // the back gesture
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll(); }, { signal: closed.signal });

  document.body.append(dialog);
  render();
  dialog.showModal();
  void poll();
  return { close };
}

let styles = null;
/** Resolves once the stylesheet is there, so the panel never shows without it. */
function loadStyles() {
  styles ??= new Promise((resolve) => {
    document.head.append(el('link', { rel: 'stylesheet', href: new URL('./lumex-panel.css', import.meta.url).href, on: { load: resolve, error: resolve } }));
  });
  return styles;
}

export async function openPanel(service) {
  await loadStyles();
  current?.close();
  current = createPanel(service);
}
