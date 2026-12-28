// The picture of each machine on its card. On macOS these are Apple's own device icons, read from the system
// when they're needed and never stored in the project. Everything else gets one of the drawings below.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const HARDWARE_KINDS = Object.freeze([
  'macbook-air', 'macbook-pro', 'mac-mini', 'mac-studio', 'imac', 'mac-pro', 'pc-tower', 'server',
]);
export const DEFAULT_MAC = 'macbook-pro';
const CORE_TYPES = '/System/Library/CoreServices/CoreTypes.bundle/Contents';
const ICON_SIZE = 512;
const ICON_TTL_MS = 24 * 60 * 60_000;
const RETRY_MS = 10 * 60_000; // after a failed lookup or a missing icon

export const isHardwareKind = (kind) => HARDWARE_KINDS.includes(kind);

/* Since 2022 a model is just "Mac14,2", which says nothing about what it is. */
const MAC_MODELS = {
  'macbook-air': ['14,2', '14,15', '15,12', '15,13', '16,12', '16,13'],
  'macbook-pro': ['14,5', '14,6', '14,7', '14,9', '14,10', '15,3', '15,6', '15,7', '15,8', '15,9', '15,10', '15,11', '16,1', '16,5', '16,6', '16,7', '16,8', '17,2'],
  'mac-mini': ['14,3', '14,12', '16,10', '16,11'],
  'mac-studio': ['13,1', '13,2', '14,13', '14,14', '15,14', '16,9'],
  imac: ['15,4', '15,5', '16,2', '16,3'],
  'mac-pro': ['14,8'],
};
const KIND_BY_MODEL = new Map(Object.entries(MAC_MODELS).flatMap(([kind, ids]) => ids.map((id) => [`mac${id}`, kind])));

/** "Mac14,2" or "MacBookAir10,1" -> 'macbook-air'. Null for a model it doesn't know. */
export function kindFromModel(model) {
  const id = String(model ?? '').trim().toLowerCase();
  if (KIND_BY_MODEL.has(id)) return KIND_BY_MODEL.get(id);
  if (/^macbookair\d/.test(id)) return 'macbook-air';
  if (/^macbook(pro)?\d/.test(id)) return 'macbook-pro';
  if (/^macmini\d/.test(id)) return 'mac-mini';
  if (/^imac(pro)?\d/.test(id)) return 'imac';
  if (/^macpro\d/.test(id)) return 'mac-pro';
  return null;
}

/** The "Model Name" in System Information, like "Mac mini". It also covers Macs newer than the list above. */
export function kindFromModelName(name) {
  const text = String(name ?? '').trim().toLowerCase();
  if (/^macbook air\b/.test(text)) return 'macbook-air';
  if (/^macbook\b/.test(text)) return 'macbook-pro';
  if (/^mac mini\b/.test(text)) return 'mac-mini';
  if (/^mac studio\b/.test(text)) return 'mac-studio';
  if (/^imac\b/.test(text)) return 'imac';
  if (/^mac pro\b/.test(text)) return 'mac-pro';
  return null;
}

/* Icons to look for in CoreTypes, best first. Which ones exist depends on the macOS version. */
const APPLE_ICONS = {
  'macbook-air': ['macbookair-13-2025-sky-blue', 'macbookair-13-2022-silver', 'macbookair-2018-silver', 'macbookair'],
  'macbook-pro': ['macbookpro-14-late-2023-2-space-black', 'macbookpro-14-2021-space-gray', 'macbookpro-16-space-gray', 'macbookpro-15'],
  'mac-mini': ['macmini-2024', 'macmini-2020', 'macmini-2018', 'macmini'],
  'mac-studio': ['macstudio'],
  imac: ['imac-2024-blue', 'imac-2021-blue', 'imac-unibody-27-no-optical'],
  'mac-pro': ['macpro-2019', 'macpro-cylinder', 'macpro'],
};
/* Models that look different from the icon above. */
const TOUCH_BAR_PRO = ['macbookpro-13-retina-touchid-space-gray'];
const MODEL_ICONS = {
  'macbookpro17,1': TOUCH_BAR_PRO,
  'mac14,7': TOUCH_BAR_PRO,
  'macbookair10,1': ['macbookair-2018-space-gray'],
  'macmini9,1': ['macmini-2020'],
  'mac14,3': ['macmini-2020'],
  'mac14,12': ['macmini-2020'],
};

/* ---------- Drawings ---------- */
const svg = (defs, body, shadow = [128, 218, 92]) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="512" height="512">
<defs><radialGradient id="ground"><stop offset="0" stop-color="#000" stop-opacity=".55"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>${defs}</defs>
<ellipse cx="${shadow[0]}" cy="${shadow[1]}" rx="${shadow[2]}" ry="9" fill="url(#ground)"/>
${body}
</svg>`;
const linear = (id, stops, dir = 'x1="0" y1="0" x2="0" y2="1"') => `<linearGradient id="${id}" ${dir}>${stops.map(([at, color, alpha]) => `<stop offset="${at}" stop-color="${color}"${alpha === undefined ? '' : ` stop-opacity="${alpha}"`}/>`).join('')}</linearGradient>`;
const glow = (id, color, alpha = 0.9) => `<radialGradient id="${id}"><stop offset="0" stop-color="${color}" stop-opacity="${alpha}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`;

function laptop({ shell, edge, deck, wall, base }) {
  return svg(
    linear('shell', shell) + linear('deck', deck, 'x1="0" y1="0" x2="1" y2="0"') + linear('lip', edge)
      + linear('wall', wall, 'x1="0" y1="0" x2="1" y2="1"') + linear('gloss', [[0, '#fff', 0.16], [0.5, '#fff', 0.02], [1, '#fff', 0]], 'x1="0" y1="0" x2="1" y2="1"')
      + glow('bloom', '#fff', 0.5) + '<clipPath id="screen"><rect x="51" y="63" width="154" height="96" rx="4"/></clipPath>',
    `<rect x="44" y="56" width="168" height="116" rx="10" fill="url(#shell)"/>
<rect x="45.500" y="57.500" width="165" height="113" rx="8.500" fill="#060607"/>
<g clip-path="url(#screen)"><rect x="47" y="60" width="162" height="102" fill="url(#wall)"/>
<ellipse cx="86" cy="164" rx="92" ry="46" fill="url(#bloom)" opacity=".55"/><path d="M40 146c40-34 74-6 108-30s50-20 70-14v70H40z" fill="#fff" opacity=".11"/><path d="M40 160c44-22 82 2 116-16s42-12 62-8v36H40z" fill="#000" opacity=".16"/></g>
<path d="M51 67a4 4 0 0 1 4-4h92L98 159H55a4 4 0 0 1-4-4z" fill="url(#gloss)"/>
<path d="M118 62.500h20v3.500a3 3 0 0 1-3 3h-14a3 3 0 0 1-3-3z" fill="#060607"/>
<path d="M44 169h168v4H44z" fill="#0b0b0d"/>
<path d="M22 173h212v${base}a7 7 0 0 1-7 7H29a7 7 0 0 1-7-7z" fill="url(#deck)"/>
<path d="M22 173h212v2H22z" fill="#fff" opacity=".42"/>
<path d="M22 ${175 + base}h212a10 10 0 0 1-9 5H31a10 10 0 0 1-9-5z" fill="url(#lip)"/>
<path d="M106 173h44v1.500a4 4 0 0 1-4 4h-36a4 4 0 0 1-4-4z" fill="#000" opacity=".28"/>`,
    [128, 190, 112],
  );
}

/** The mini and the Studio are the same box at different heights. */
function box({ top, height, front }) {
  const bottom = top + 34 + height;
  return svg(
    linear('lid', [[0, '#f4f5f7'], [1, '#c9ccd1']]) + linear('side', [[0, '#b9bcc2'], [0.12, '#dcdee2'], [0.8, '#a9acb3'], [1, '#777a81']])
      + linear('round', [[0, '#000', 0.34], [0.12, '#000', 0], [0.88, '#000', 0], [1, '#000', 0.34]], 'x1="0" y1="0" x2="1" y2="0"'),
    `<path d="M62 ${bottom}h132v5a4 4 0 0 1-4 4H66a4 4 0 0 1-4-4z" fill="#1b1c1f"/>
<path d="M44 ${top + 32}h168v${height - 14}a16 16 0 0 1-16 16H60a16 16 0 0 1-16-16z" fill="url(#side)"/>
<path d="M44 ${top + 32}h168v${height - 14}a16 16 0 0 1-16 16H60a16 16 0 0 1-16-16z" fill="url(#round)"/>
<path d="M75 ${top}h106c9 0 14 3 18 10l11 17c5 9 1 17-10 17H56c-11 0-15-8-10-17l11-17c4-7 9-10 18-10z" fill="url(#lid)"/>
<path d="M46 ${top + 36}c1 5 5 8 10 8h144c5 0 9-3 10-8" fill="none" stroke="#fff" stroke-opacity=".75" stroke-width="1.200"/>
<ellipse cx="128" cy="${top + 21}" rx="15" ry="7" fill="#8b8e95" opacity=".32"/>
${front(bottom)}`,
    [128, bottom + 7, 96],
  );
}
const usbC = (x, y) => `<rect x="${x}" y="${y}" width="15" height="5.500" rx="2.750" fill="#26272b"/><rect x="${x + 3}" y="${y + 2.2}" width="9" height="1.200" rx=".6" fill="#6d7078"/>`;

const DRAWINGS = {
  'macbook-air': () => laptop({
    shell: [[0, '#e9ebee'], [1, '#a4a8af']], edge: [[0, '#8f939a'], [1, '#5f636a']],
    deck: [[0, '#9b9fa6'], [0.08, '#e3e5e8'], [0.5, '#f1f2f4'], [0.92, '#e3e5e8'], [1, '#9b9fa6']],
    wall: [[0, '#0b3f8f'], [0.45, '#2f8be0'], [0.8, '#8fd2f5'], [1, '#e2f3fb']], base: 4,
  }),
  'macbook-pro': () => laptop({
    shell: [[0, '#6b6d73'], [1, '#2b2c30']], edge: [[0, '#2f3034'], [1, '#131316']],
    deck: [[0, '#2f3035'], [0.08, '#66686f'], [0.5, '#7b7d84'], [0.92, '#66686f'], [1, '#2f3035']],
    wall: [[0, '#1b1036'], [0.4, '#5a2b9c'], [0.72, '#c2488c'], [1, '#f6a25e']], base: 8,
  }),
  'mac-mini': () => box({
    top: 92, height: 50,
    front: (bottom) => `${usbC(66, bottom - 27)}${usbC(88, bottom - 27)}<circle cx="172" cy="${bottom - 24}" r="3.200" fill="#26272b"/><circle cx="188" cy="${bottom - 24}" r="1.700" fill="#fff"/>`,
  }),
  'mac-studio': () => box({
    top: 64, height: 88,
    front: (bottom) => `${usbC(66, bottom - 27)}${usbC(88, bottom - 27)}<rect x="146" y="${bottom - 26}" width="29" height="3.400" rx="1.700" fill="#26272b"/><circle cx="188" cy="${bottom - 24}" r="1.700" fill="#fff"/>`,
  }),
  imac: () => svg(
    linear('chin', [[0, '#8fb9e2'], [1, '#6f9fd0']]) + linear('wall', [[0, '#123a86'], [0.5, '#3f7fd6'], [1, '#a9d6f7']], 'x1="0" y1="0" x2="1" y2="1"')
      + linear('stand', [[0, '#5c89b8'], [0.35, '#a7c9ea'], [1, '#7ea9d4']]) + linear('gloss', [[0, '#fff', 0.2], [1, '#fff', 0]], 'x1="0" y1="0" x2="1" y2="1"')
      + '<clipPath id="screen"><rect x="37" y="43" width="182" height="105" rx="2"/></clipPath>',
    `<path d="M103 178h50l5 32H98z" fill="url(#stand)"/><path d="M90 210h76a4 4 0 0 1 4 4v1H86v-1a4 4 0 0 1 4-4z" fill="#b9d5ef"/>
<rect x="28" y="34" width="200" height="150" rx="9" fill="url(#chin)"/><path d="M37 34h182a9 9 0 0 1 9 9v114H28V43a9 9 0 0 1 9-9z" fill="#eef2f6"/>
<g clip-path="url(#screen)"><path d="M37 43h182v105H37z" fill="url(#wall)"/><path d="M30 128c46-36 84 0 122-26s50-16 76-12v64H30z" fill="#fff" opacity=".16"/><path d="M30 144c50-20 90 6 128-12s46-8 70-6v28H30z" fill="#0b2a66" opacity=".28"/><path d="M37 43h110L84 148H37z" fill="url(#gloss)"/></g>
<path d="M28 157h200v1H28z" fill="#5f8fc2" opacity=".6"/>`,
    [128, 216, 60],
  ),
  'mac-pro': () => svg(
    linear('body', [[0, '#a3a6ad'], [0.1, '#e4e6e9'], [0.9, '#d2d4d8'], [1, '#8b8e95']], 'x1="0" y1="0" x2="1" y2="0"') + linear('tube', [[0, '#f5f6f7'], [0.5, '#b3b6bc'], [1, '#7b7e85']])
      + '<radialGradient id="hole" cx=".42" cy=".38"><stop offset="0" stop-color="#1a1b1e"/><stop offset=".62" stop-color="#3a3c41"/><stop offset="1" stop-color="#8d9097"/></radialGradient>'
      + '<pattern id="lattice" x="78" y="62" width="20" height="17.320" patternUnits="userSpaceOnUse"><circle cx="10" cy="8.660" r="7.900" fill="url(#hole)"/><circle cx="0" cy="0" r="7.900" fill="url(#hole)"/><circle cx="20" cy="0" r="7.900" fill="url(#hole)"/><circle cx="0" cy="17.320" r="7.900" fill="url(#hole)"/><circle cx="20" cy="17.320" r="7.900" fill="url(#hole)"/></pattern>',
    `<path d="M72 52V38a10 10 0 0 1 10-10h92a10 10 0 0 1 10 10v14h-9V41a4 4 0 0 0-4-4H85a4 4 0 0 0-4 4v11z" fill="url(#tube)"/>
<path d="M72 206h9v10h-9zM175 206h9v10h-9z" fill="url(#tube)"/><rect x="66" y="48" width="124" height="162" rx="7" fill="url(#body)"/>
<rect x="74" y="57" width="108" height="144" rx="4" fill="#c3c6cb"/><rect x="74" y="57" width="108" height="144" rx="4" fill="url(#lattice)"/>
<path d="M73 49.500h110" stroke="#fff" stroke-opacity=".85" stroke-width="1.200"/>`,
    [128, 217, 78],
  ),
  'pc-tower': () => svg(
    linear('side', [[0, '#4a4d55'], [0.5, '#2c2e34'], [1, '#17181c']], 'x1="0" y1="0" x2="1" y2="1"') + linear('front', [[0, '#5b5e67'], [0.25, '#34363d'], [1, '#141519']], 'x1="0" y1="0" x2=".6" y2="1"')
      + linear('glass', [[0, '#1b2030'], [0.55, '#0c0e15'], [1, '#07080b']], 'x1="0" y1="0" x2="1" y2="1"') + linear('sheen', [[0, '#fff', 0.2], [1, '#fff', 0.02]], 'x1="0" y1="0" x2="1" y2="1"')
      + linear('led', [[0, '#8fd8ff'], [0.5, '#5a8cff'], [1, '#9a6bff']], 'gradientUnits="userSpaceOnUse" x1="0" y1="46" x2="0" y2="210"') + linear('card', [[0, '#3b3f4b'], [1, '#1a1c23']])
      + glow('blue', '#4d8dff', 0.75) + glow('violet', '#8a5bff', 0.7) + glow('halo', '#5a8cff', 0.5)
      + '<clipPath id="pane"><path d="M59 58 142 47v167L59 200z"/></clipPath><pattern id="mesh" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="skewY(8)"><circle cx="2" cy="2" r="1.050" fill="#08090b"/></pattern>',
    `<ellipse cx="182" cy="134" rx="66" ry="98" fill="url(#halo)" opacity=".38"/>
<path d="M58 205l14 2.400v7l-14-2.400zM132 218l14 2.400v6l-14-2.400zM192 214l10-2v7l-10 2z" fill="#0a0b0d"/>
<path d="M54 49a4 4 0 0 1 3.500-4L150 32v192L53.500 208a4 4 0 0 1-3.500-4z" fill="url(#side)"/>
<path d="M150 32l54 8.600a4 4 0 0 1 3.400 4V209a4 4 0 0 1-3.400 4L150 224z" fill="url(#front)"/>
<path d="M59 58 142 47v167L59 200z" fill="url(#glass)"/>
<g clip-path="url(#pane)"><ellipse cx="86" cy="86" rx="50" ry="50" fill="url(#blue)" opacity=".62"/><ellipse cx="126" cy="184" rx="54" ry="50" fill="url(#violet)" opacity=".6"/>
<path d="M66 68l50-6.500v62l-50 2z" fill="#0b0d14" opacity=".62"/><path d="M104 70l3.500-.4v36l-3.500.3zM110 69l3.500-.4v36l-3.500.3z" fill="#7fb4ff" opacity=".7"/>
<g fill="none"><ellipse cx="85" cy="92" rx="15" ry="16.500" stroke="#86c5ff" stroke-width="2.200"/><ellipse cx="85" cy="92" rx="11" ry="12.500" stroke="#2a3348" stroke-width="5"/><ellipse cx="85" cy="92" rx="3" ry="3.500" fill="#93a4c8"/>
<ellipse cx="131" cy="78" rx="8.500" ry="17" stroke="#86a8ff" stroke-width="1.800"/><ellipse cx="131" cy="118" rx="8.500" ry="17" stroke="#8f95ff" stroke-width="1.800"/><ellipse cx="131" cy="158" rx="8.500" ry="17" stroke="#a184ff" stroke-width="1.800"/></g>
<path d="M62 136l56 1.500v20l-56-3z" fill="url(#card)"/><path d="M62 136l56 1.500v2l-56-1.500z" fill="#9db8ff"/><path d="M68 143l20 .6v7l-20-1zM93 144l20 .6v7l-20-1z" fill="#0b0c10"/>
<path d="M59 176l83 10v34l-83-14z" fill="#111318"/><path d="M59 176l83 10v1.200l-83-10z" fill="#fff" opacity=".14"/>
<path d="M59 58l46-6-46 96z" fill="url(#sheen)" opacity=".62"/><path d="M116 50.500l10-1.300L59 190v-20z" fill="#fff" opacity=".045"/></g>
<path d="M59 58 142 47v167L59 200z" fill="none" stroke="#fff" stroke-opacity=".13"/>
<path d="M161 46l37 5.500v149l-37 7.500z" fill="#1d1f24"/><path d="M161 46l37 5.500v149l-37 7.500z" fill="url(#mesh)"/><path d="M161 46l37 5.500v149l-37 7.500z" fill="none" stroke="#000" stroke-opacity=".5"/>
<path d="M155.500 46v164" stroke="url(#led)" stroke-width="5" stroke-linecap="round" opacity=".28"/><path d="M155.500 46v164" stroke="url(#led)" stroke-width="1.700" stroke-linecap="round"/>
<path d="M54 46.500 150 33l54 8.600" fill="none" stroke="#fff" stroke-opacity=".42" stroke-width="1.200" stroke-linejoin="round"/><path d="M150 33v190" stroke="#fff" stroke-opacity=".2"/>`,
    [130, 218, 98],
  ),
  server: () => {
    const unit = (y, on) => `<rect x="38" y="${y}" width="180" height="42" rx="6" fill="url(#unit)"/><path d="M44 ${y + 1}h168" stroke="#fff" stroke-opacity=".34"/>
<rect x="50" y="${y + 9}" width="104" height="24" rx="3" fill="#0d0e11"/><rect x="50" y="${y + 9}" width="104" height="24" rx="3" fill="url(#vent)"/>
<circle cx="172" cy="${y + 21}" r="7" fill="url(#lamp)" opacity=".6"/><circle cx="172" cy="${y + 21}" r="2.400" fill="#6ee7b7"/><circle cx="184" cy="${y + 21}" r="2.400" fill="${on ? '#7cb8ff' : '#3a3d45'}"/><rect x="196" y="${y + 13}" width="9" height="16" rx="2" fill="#15161a" stroke="#5b5e67" stroke-width=".8"/>`;
    return svg(
      linear('unit', [[0, '#565962'], [0.5, '#34363d'], [1, '#1c1d22']]) + glow('lamp', '#34d399', 0.9)
        + '<pattern id="vent" width="6" height="6" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="1.500" fill="#3b3e47"/></pattern>',
      `<path d="M46 50h8v164h-8zM202 50h8v164h-8z" fill="#111215"/>${unit(56, true)}${unit(106, false)}${unit(156, true)}`,
      [128, 214, 100],
    );
  },
};

const drawings = new Map(); // kind -> artwork

/** The drawing for a kind of machine, as SVG text. Null for a kind that doesn't exist. */
export function fallbackSvg(kind) {
  return isHardwareKind(kind) ? DRAWINGS[kind]() : null;
}

const etagOf = (body) => `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 20)}"`;
function drawing(kind) {
  if (!drawings.has(kind)) {
    const body = Buffer.from(fallbackSvg(kind), 'utf8');
    drawings.set(kind, { kind, type: 'image/svg+xml', body, etag: etagOf(body) });
  }
  return drawings.get(kind);
}

function runFile(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') }));
  });
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** `platform`, `run`, `coreTypes` and `now` are only passed in by tests. */
export function createMachineIcons({ platform = process.platform, run = runFile, coreTypes = CORE_TYPES, now = Date.now } = {}) {
  const icons = new Map();      // icon file names to try -> { at, ttl, art: Promise }
  const lastModel = new Map();  // machine id -> model, so a Mac keeps its picture while it's offline
  const warned = new Set();
  let local = null;             // { at, ttl, found: Promise<{ model, kind }> }

  /** This Mac's own model. Newer Macs than MAC_MODELS are recognised by their name instead. */
  function localMac() {
    if (local && now() - local.at < local.ttl) return local.found;
    const entry = { at: now(), ttl: ICON_TTL_MS };
    entry.found = (async () => {
      if (platform !== 'darwin') return { model: '', kind: null };
      const res = await run('/usr/sbin/sysctl', ['-n', 'hw.model']);
      const model = res.ok ? res.stdout.trim() : '';
      let kind = kindFromModel(model);
      if (!kind) {
        const info = await run('/usr/sbin/system_profiler', ['SPHardwareDataType']);
        kind = kindFromModelName(info.ok && /Model Name:\s*(.+)/.exec(info.stdout)?.[1]);
      }
      if (!kind) entry.ttl = RETRY_MS;
      return { model, kind };
    })();
    local = entry;
    return entry.found;
  }

  function configuredKind(machine) {
    if (machine.hardware === undefined || machine.hardware === null) return null;
    const kind = String(machine.hardware).trim().toLowerCase();
    if (isHardwareKind(kind)) return kind;
    if (kind !== 'auto' && !warned.has(machine.id)) {
      warned.add(machine.id);
      console.error(`[machine-icons] ${machine.id}: unknown hardware "${machine.hardware}", using auto. Use one of: auto, ${HARDWARE_KINDS.join(', ')}.`);
    }
    return null;
  }

  /** What the machine is. `sure` is false when it's only a guess, like a Mac that hasn't been online yet. */
  async function resolve(machine, status = null) {
    if (status?.modelId) lastModel.set(machine.id, status.modelId);
    const configured = configuredKind(machine);
    const isLocal = machine.type === 'local-mac';
    if (machine.type === 'remote-win') return { kind: configured || 'pc-tower', model: '', sure: true };
    if (!isLocal && machine.type !== 'remote-mac') return { kind: configured || 'server', model: '', sure: true };
    const own = isLocal ? await localMac() : null;
    const model = own?.model || lastModel.get(machine.id) || '';
    const detected = own?.kind || kindFromModel(model);
    // The model only picks the icon when it agrees with what the config says.
    if (configured) return { kind: configured, model: detected === configured ? model : '', sure: true };
    return { kind: detected || DEFAULT_MAC, model, sure: Boolean(detected) };
  }

  async function findIcon(names) {
    const library = await fs.readdir(path.join(coreTypes, 'Library')).catch(() => []);
    const dirs = [
      path.join(coreTypes, 'Resources'),
      ...library.filter((name) => /^CoreTypes-.*\.bundle$/.test(name)).sort().map((name) => path.join(coreTypes, 'Library', name, 'Contents', 'Resources')),
    ];
    for (const name of names) {
      for (const dir of dirs) {
        const file = path.join(dir, `com.apple.${name}.icns`);
        if (await fs.access(file, fs.constants.R_OK).then(() => true, () => false)) return file;
      }
    }
    return null;
  }

  async function renderIcon(names) {
    const icon = await findIcon(names);
    if (!icon) return null;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-icon-'));
    try {
      const out = path.join(dir, 'icon.png');
      const res = await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', String(ICON_SIZE), icon, '--out', out]);
      const body = res.ok ? await fs.readFile(out) : null;
      return body?.subarray(0, 8).equals(PNG_MAGIC) ? body : null;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  /** { kind, type, body, etag } for a kind of machine. Null for a kind that doesn't exist. */
  async function artwork(kind, model = '') {
    if (!isHardwareKind(kind)) return null;
    if (platform !== 'darwin' || !APPLE_ICONS[kind]) return drawing(kind);
    const own = MODEL_ICONS[model.toLowerCase()];
    const names = [...(own && kindFromModel(model) === kind ? own : []), ...APPLE_ICONS[kind]];
    const key = names.join();
    const cached = icons.get(key);
    if (cached && now() - cached.at < cached.ttl) return cached.art;
    const entry = { at: now(), ttl: ICON_TTL_MS };
    entry.art = renderIcon(names).catch(() => null).then((body) => {
      if (body) return { kind, type: 'image/png', body, etag: etagOf(body) };
      entry.ttl = RETRY_MS;
      return drawing(kind);
    });
    icons.set(key, entry);
    return entry.art;
  }

  return {
    resolve,
    artwork,
    /** What `/api/fleet` says about a machine's picture. */
    async view(machine, status) {
      const { kind } = await resolve(machine, status);
      return { hardware: kind, artworkUrl: `/api/machines/${encodeURIComponent(machine.id)}/artwork` };
    },
    async forMachine(machine) {
      const { kind, model, sure } = await resolve(machine);
      return { ...await artwork(kind, model), sure };
    },
  };
}
