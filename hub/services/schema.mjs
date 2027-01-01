import path from 'node:path';

export const ALLOWED_ICONS = new Set([
  'server',
  'globe',
  'terminal',
  'database',
  'cpu',
  'sparkles',
  'file',
  'play',
  'lumex',
  'mac',
  'pc',
  'gdrive',
  'tailscale',
]);

/** Which list a service is shown in: Services, or Network for what the machines connect through. */
export const SERVICE_CATEGORIES = new Set(['service', 'network']);

/** Icons for rows: the service icons plus logos and parts. The web UI draws them. */
export const ROW_ICONS = new Set([...ALLOWED_ICONS, 'railway', 'cloudflare', 'github', 'postgres', 'caddy', 'bucket', 'disk', 'plug']);

/** Icons an entry in a row's menu can name. */
export const ROW_ACTION_ICONS = new Set(['send', 'copy', 'pulse']);

export const PROBE_TYPES = new Set(['http', 'tcp', 'process', 'launchd', 'docker', 'file']);
export const CONTROL_TYPES = new Set(['launchd', 'docker']);
export const ROW_KINDS = new Set(['status', 'kv', 'time', 'action']);

/** An app in `update-app --list`. */
export const UPDATE_APP_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Any service id (including built-in `<machine>:lumex-browser` and cloud app ids). */
export const PARENT_ID_RE = /^[a-z0-9][a-z0-9:_-]{0,95}$/i;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** Built-in Lumex used this id before it had to be listed in config.services. */
const LEGACY_LUMEX_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}:lumex-browser$/;
const SAFE_LABEL_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const SAFE_DOCKER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_HOST_RE = /^[a-zA-Z0-9._:-]{1,253}$/;
const SAFE_ICON_PATH_RE = /^\/icons\/[a-z0-9][a-z0-9_-]{0,47}\.(png|svg)$/i;
const SAFE_JSON_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

const ALLOWED_SERVICE_KEYS = new Set([
  'id',
  'name',
  'machineId',
  'icon',
  'category',
  'url',
  'port',
  'description',
  'enabled',
  'probe',
  'probes',
  'control',
  'adapter',
  'adapterConfig',
  'blocksAutoShutdown',
  'updateApp',
  'parent',
]);

const FORBIDDEN_SHELL_KEYS = ['command', 'cmd', 'exec', 'shell', 'startCmd', 'stopCmd', 'script'];

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function validateServiceId(id) {
  if (typeof id !== 'string' || !(SAFE_ID_RE.test(id) || LEGACY_LUMEX_ID_RE.test(id))) {
    throw new Error(`Invalid service id "${id}". Use 1-48 lowercase letters, digits, hyphens, or underscores.`);
  }
  return id;
}

export function validateParentId(parent, label = 'parent') {
  if (typeof parent !== 'string' || !PARENT_ID_RE.test(parent.trim())) {
    throw new Error(`Invalid ${label} "${parent}". Use a service id like "pc:lumex-browser" or "tailscale".`);
  }
  return parent.trim();
}

export function validateSafeUrl(raw, label = 'url') {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${label} must be a non-empty http(s) URL.`);
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${label} is not a valid URL: "${raw}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https:// (got "${parsed.protocol}").`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials.`);
  }
  return parsed.toString();
}

export function validateIcon(raw) {
  if (raw === undefined || raw === null || raw === '') return 'server';
  if (typeof raw !== 'string') throw new Error('icon must be a string.');
  const trimmed = raw.trim();
  if (ALLOWED_ICONS.has(trimmed) || SAFE_ICON_PATH_RE.test(trimmed)) return trimmed;
  throw new Error(
    `Invalid icon "${trimmed}". Use one of [${[...ALLOWED_ICONS].join(', ')}] or "/icons/<name>.png|.svg".`
  );
}

function validateTimeoutMs(raw, fallback = 1500) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 100 || n > 5000) {
    throw new Error('timeoutMs must be an integer between 100 and 5000.');
  }
  return n;
}

function validatePort(raw, label = 'port') {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535.`);
  }
  return n;
}

function validateExtractItem(item, idx) {
  if (!isPlainObject(item)) throw new Error(`extract[${idx}] must be an object.`);
  const p = String(item.path || '').trim();
  if (!p) throw new Error(`extract[${idx}].path is required.`);
  const segments = p.split('.');
  for (const seg of segments) {
    if (!SAFE_JSON_SEGMENT_RE.test(seg) || FORBIDDEN_SEGMENTS.has(seg)) {
      throw new Error(`extract[${idx}].path has invalid segment "${seg}".`);
    }
  }
  const label = String(item.label || '').trim();
  if (!label || label.length > 80) throw new Error(`extract[${idx}].label must be 1-80 characters.`);
  const kind = item.kind ? String(item.kind) : 'kv';
  if (!['kv', 'status', 'time'].includes(kind)) {
    throw new Error(`extract[${idx}].kind must be "kv", "status", or "time".`);
  }
  const section = item.section ? String(item.section).trim().slice(0, 80) : null;
  const suffix = item.suffix ? String(item.suffix).slice(0, 24) : '';
  return { path: p, segments, label, kind, section, suffix };
}

export function validateProbe(raw, idx = 0) {
  if (!isPlainObject(raw)) throw new Error(`probe[${idx}] must be an object.`);
  for (const key of FORBIDDEN_SHELL_KEYS) {
    if (key in raw) throw new Error(`probe[${idx}] cannot contain raw shell field "${key}".`);
  }
  const type = String(raw.type || '').trim();
  if (!PROBE_TYPES.has(type)) {
    throw new Error(`probe[${idx}].type "${type}" is invalid. Allowed: ${[...PROBE_TYPES].join(', ')}.`);
  }

  const base = {
    type,
    label: raw.label ? String(raw.label).trim().slice(0, 80) : null,
    required: raw.required !== false,
    timeoutMs: validateTimeoutMs(raw.timeoutMs, 1500),
    onLabel: raw.onLabel ? String(raw.onLabel).trim().slice(0, 40) : null,
    offLabel: raw.offLabel ? String(raw.offLabel).trim().slice(0, 40) : null,
  };

  if (type === 'http') {
    const url = validateSafeUrl(raw.url, `probe[${idx}].url`);
    const method = raw.method ? String(raw.method).toUpperCase() : 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      throw new Error(`probe[${idx}].method must be GET or HEAD.`);
    }
    let expectStatus = [200];
    if (raw.expectStatus !== undefined) {
      const list = Array.isArray(raw.expectStatus) ? raw.expectStatus : [raw.expectStatus];
      expectStatus = list.map((s) => {
        const n = Number(s);
        if (!Number.isInteger(n) || n < 100 || n > 599) {
          throw new Error(`probe[${idx}].expectStatus must contain HTTP status codes (100-599).`);
        }
        return n;
      });
    }
    const extract = Array.isArray(raw.extract)
      ? raw.extract.map((item, i) => validateExtractItem(item, i))
      : [];
    return { ...base, url, method, expectStatus, extract };
  }

  if (type === 'tcp') {
    const host = raw.host ? String(raw.host).trim() : '127.0.0.1';
    if (!SAFE_HOST_RE.test(host)) throw new Error(`probe[${idx}].host "${host}" is invalid.`);
    const port = validatePort(raw.port, `probe[${idx}].port`);
    return { ...base, host, port };
  }

  if (type === 'process') {
    const name = String(raw.name || '').trim();
    if (!name || name.length > 100 || /[\r\n\0]/.test(name)) {
      throw new Error(`probe[${idx}].name must be a valid process name.`);
    }
    return { ...base, name };
  }

  if (type === 'launchd') {
    const label = String(raw.launchdLabel || raw.label || '').trim();
    if (!SAFE_LABEL_RE.test(label)) {
      throw new Error(`probe[${idx}].launchdLabel "${label}" is invalid.`);
    }
    return {
      ...base,
      label: raw.displayLabel ? String(raw.displayLabel).trim().slice(0, 80) : (raw.launchdLabel && raw.label ? String(raw.label).trim().slice(0, 80) : label),
      launchdLabel: label,
    };
  }

  if (type === 'docker') {
    const container = String(raw.container || '').trim();
    if (!SAFE_DOCKER_RE.test(container)) {
      throw new Error(`probe[${idx}].container "${container}" is invalid.`);
    }
    return { ...base, container };
  }

  if (type === 'file') {
    const filePath = String(raw.path || '').trim();
    if (!filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
      throw new Error(`probe[${idx}].path must be an absolute file path.`);
    }
    return {
      ...base,
      path: filePath,
      showSize: raw.showSize !== false,
      showMtime: raw.showMtime === true,
    };
  }

  throw new Error(`Unsupported probe type: ${type}`);
}

export function validateControl(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw new Error('control must be an object.');
  for (const key of FORBIDDEN_SHELL_KEYS) {
    if (key in raw) throw new Error(`control cannot contain raw shell field "${key}". Use a whitelisted driver or adapter.`);
  }
  const type = String(raw.type || '').trim();
  if (!CONTROL_TYPES.has(type)) {
    throw new Error(`control.type "${type}" is invalid. Allowed: ${[...CONTROL_TYPES].join(', ')}.`);
  }

  const base = {
    type,
    confirmStop: raw.confirmStop !== false,
    startLabel: raw.startLabel ? String(raw.startLabel).trim().slice(0, 32) : 'Start',
    stopLabel: raw.stopLabel ? String(raw.stopLabel).trim().slice(0, 32) : 'Stop',
    allowRestart: raw.allowRestart === true,
    wakeOnStart: raw.wakeOnStart === true,
  };

  if (type === 'launchd') {
    const label = String(raw.label || '').trim();
    if (!SAFE_LABEL_RE.test(label)) {
      throw new Error(`control.label "${label}" is invalid for launchd.`);
    }
    return { ...base, label };
  }

  if (type === 'docker') {
    const container = String(raw.container || '').trim();
    if (!SAFE_DOCKER_RE.test(container)) {
      throw new Error(`control.container "${container}" is invalid for docker.`);
    }
    return { ...base, container };
  }

  throw new Error(`Unsupported control type: ${type}`);
}

export function validateServiceConfig(raw, { machineIds = null } = {}) {
  if (!isPlainObject(raw)) throw new Error('Service definition must be an object.');

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_SHELL_KEYS.includes(key)) {
      throw new Error(`Service "${raw.id || '(unnamed)'}" cannot include raw shell field "${key}".`);
    }
    if (!ALLOWED_SERVICE_KEYS.has(key)) {
      throw new Error(`Service "${raw.id || '(unnamed)'}" has unknown field "${key}".`);
    }
  }

  const id = validateServiceId(raw.id);
  const name = String(raw.name || '').trim();
  if (!name || name.length > 64) {
    throw new Error(`Service "${id}" requires a name (1-64 characters).`);
  }

  const machineId = String(raw.machineId || '').trim();
  if (!machineId) {
    throw new Error(`Service "${id}" requires machineId.`);
  }
  if (machineIds && !machineIds.has(machineId)) {
    throw new Error(`Service "${id}" references unknown machineId "${machineId}".`);
  }

  const enabled = raw.enabled !== false;
  const icon = validateIcon(raw.icon);
  const category = raw.category ?? 'service';
  if (!SERVICE_CATEGORIES.has(category)) {
    throw new Error(`Service "${id}".category must be one of: ${[...SERVICE_CATEGORIES].join(', ')}.`);
  }
  const url = raw.url ? validateSafeUrl(raw.url, `service "${id}".url`) : null;
  const port = raw.port !== undefined && raw.port !== null ? validatePort(raw.port, `service "${id}".port`) : null;
  const description = raw.description ? String(raw.description).trim().slice(0, 160) : null;
  const blocksAutoShutdown = raw.blocksAutoShutdown === true;

  // The app's name in `update-app --list`, for the update buttons on its page.
  const updateApp = raw.updateApp ?? null;
  if (updateApp !== null && (typeof updateApp !== 'string' || !UPDATE_APP_RE.test(updateApp))) {
    throw new Error(`Service "${id}".updateApp must be an app in \`update-app --list\`.`);
  }

  // Optional parent service id to show this service attached under it.
  const parent = raw.parent !== undefined && raw.parent !== null && raw.parent !== ''
    ? validateParentId(raw.parent, `service "${id}".parent`)
    : null;
  if (parent === id) {
    throw new Error(`Service "${id}" cannot be its own parent.`);
  }

  let adapter = null;
  if (raw.adapter !== undefined && raw.adapter !== null) {
    if (typeof raw.adapter !== 'string' || !SAFE_ID_RE.test(raw.adapter)) {
      throw new Error(`Service "${id}" has invalid adapter name "${raw.adapter}".`);
    }
    adapter = raw.adapter;
  }

  const adapterConfig = isPlainObject(raw.adapterConfig) ? raw.adapterConfig : {};

  let probes = [];
  if (raw.probes !== undefined) {
    if (!Array.isArray(raw.probes)) throw new Error(`Service "${id}".probes must be an array.`);
    probes = raw.probes.map((p, i) => validateProbe(p, i));
  } else if (raw.probe !== undefined && raw.probe !== null) {
    probes = [validateProbe(raw.probe, 0)];
  }

  if (enabled && !adapter && probes.length === 0) {
    throw new Error(`Service "${id}" must define at least one probe or an adapter.`);
  }

  const control = validateControl(raw.control);

  return {
    id,
    name,
    machineId,
    icon,
    category,
    url,
    port,
    description,
    enabled,
    probes,
    control,
    adapter,
    adapterConfig,
    blocksAutoShutdown,
    updateApp,
    parent,
  };
}

export function validateServicesConfig(rawList, { machines = [] } = {}) {
  if (rawList === undefined || rawList === null) {
    return { services: [], warnings: [] };
  }
  if (!Array.isArray(rawList)) {
    throw new Error('config.services must be an array.');
  }
  const machineIds = new Set(machines.map((m) => m.id));
  const seenIds = new Set();
  const seenPorts = new Map(); // `${machineId}:${port}` -> serviceId
  const services = [];
  const warnings = [];

  for (const raw of rawList) {
    const svc = validateServiceConfig(raw, { machineIds: machineIds.size ? machineIds : null });
    if (seenIds.has(svc.id)) {
      throw new Error(`Duplicate service id "${svc.id}".`);
    }
    seenIds.add(svc.id);

    if (svc.enabled && svc.port) {
      const portKey = `${svc.machineId}:${svc.port}`;
      if (seenPorts.has(portKey)) {
        throw new Error(
          `Port collision on machine "${svc.machineId}": port ${svc.port} is used by both "${seenPorts.get(portKey)}" and "${svc.id}".`
        );
      }
      seenPorts.set(portKey, svc.id);
    }

    if (svc.enabled && svc.control?.type === 'launchd') {
      const m = machines.find((x) => x.id === svc.machineId);
      if (m && m.type !== 'local-mac') {
        warnings.push(`Service "${svc.id}" uses launchd control on machine "${svc.machineId}" (${m.type}); launchd only runs on local-mac.`);
      }
    }

    services.push(svc);
  }

  return { services, warnings };
}

function sanitizeSafeWebUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Up to three entries in a row's three-dot menu. Each does one thing: run a harmless action, copy text, or open Drop for a device. */
function sanitizeRowActions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (!isPlainObject(item) || !ROW_ACTION_ICONS.has(item.icon)) return null;
    const label = String(item.label || '').trim().slice(0, 40);
    if (!label) return null;
    const base = { icon: item.icon, label };
    if (item.action) return { ...base, action: String(item.action).trim().slice(0, 100) };
    if (item.copyText) return { ...base, copyText: String(item.copyText).slice(0, 500) };
    if (SAFE_ID_RE.test(item.dropTo || '')) return { ...base, dropTo: item.dropTo };
    return null;
  }).filter(Boolean).slice(0, 3);
}

export function sanitizeRow(raw) {
  if (!isPlainObject(raw)) return null;
  const kind = String(raw.kind || '');
  if (!ROW_KINDS.has(kind)) return null;
  const label = String(raw.label || '').trim().slice(0, 80);
  if (!label) return null;
  const sub = raw.sub ? String(raw.sub).trim().slice(0, 140) : null;
  const url = raw.url ? sanitizeSafeWebUrl(raw.url) : null;
  const actions = kind === 'action' ? [] : sanitizeRowActions(raw.actions);
  const extra = { ...(actions.length ? { actions } : {}), ...(sub ? { sub } : {}), ...(ROW_ICONS.has(raw.icon) ? { icon: raw.icon } : {}), ...(url ? { url } : {}) };

  if (kind === 'status') {
    const ok = typeof raw.ok === 'boolean' ? raw.ok : null;
    const tone = ['ok', 'warn', 'bad', 'off'].includes(raw.tone)
      ? raw.tone
      : ok === true ? 'ok' : ok === false ? 'off' : 'off';
    const value = raw.value !== undefined && raw.value !== null
      ? String(raw.value).trim().slice(0, 80)
      : ok === true ? 'Running' : ok === false ? 'Off' : '–';
    return { kind: 'status', label, ok, tone, value, ...(raw.dotOnly === true ? { dotOnly: true } : {}), ...extra };
  }

  if (kind === 'kv') {
    if (raw.value === undefined || raw.value === null || String(raw.value).trim() === '') return null;
    const value = String(raw.value).trim().slice(0, 140);
    const tone = ['ok', 'warn', 'bad', 'dim', ''].includes(raw.tone) ? raw.tone : '';
    return {
      kind: 'kv',
      label,
      value,
      mono: raw.mono !== false,
      ...(tone ? { tone } : {}),
      ...extra,
    };
  }

  if (kind === 'time') {
    const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? raw.at : null;
    if (!at) return null;
    return { kind: 'time', label, at, ...extra };
  }

  if (kind === 'action') {
    const buttonLabel = String(raw.buttonLabel || '').trim().slice(0, 40);
    if (!buttonLabel) return null;
    const action = raw.action ? String(raw.action).trim().slice(0, 100) : null;
    const copyText = raw.copyText ? String(raw.copyText).slice(0, 500) : null;
    if (!action && !url && !copyText) return null;
    const tone = ['primary', 'danger', ''].includes(raw.tone) ? raw.tone : '';
    return {
      kind: 'action',
      label,
      buttonLabel,
      ...extra,
      ...(action ? { action } : {}),
      ...(copyText ? { copyText } : {}),
      ...(raw.confirm === true ? { confirm: true } : {}),
      ...(tone ? { tone } : {}),
    };
  }

  return null;
}

export function sanitizeSections(rawSections) {
  if (!Array.isArray(rawSections)) return [];
  const out = [];
  for (let i = 0; i < rawSections.length; i += 1) {
    const sec = rawSections[i];
    if (!isPlainObject(sec)) continue;
    const title = String(sec.title || '').trim().slice(0, 64);
    if (!title) continue;
    const id = String(sec.id || `sec-${i}`).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48);
    const rows = Array.isArray(sec.rows) ? sec.rows.map(sanitizeRow).filter(Boolean) : [];
    const emptyNote = sec.emptyNote ? String(sec.emptyNote).trim().slice(0, 240) : null;
    if (rows.length === 0 && !emptyNote) continue;
    out.push({
      id,
      title,
      rows,
      ...(emptyNote ? { emptyNote } : {}),
      // Starts closed, with `summary` next to the title.
      ...(sec.collapsed === true ? { collapsed: true } : {}),
      ...(sec.summary ? { summary: String(sec.summary).trim().slice(0, 40) } : {}),
    });
  }
  return out;
}

/** Up to three facts shown next to the status: a short `value`, or a time in `at`. */
export function sanitizeFacts(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((fact) => {
    const row = isPlainObject(fact) ? sanitizeRow({ ...fact, kind: fact.at ? 'time' : 'kv' }) : null;
    if (!row) return null;
    const { label, at, value, tone } = row;
    return at ? { label, at } : { label, value: value.slice(0, 40), ...(tone ? { tone } : {}) };
  }).filter(Boolean).slice(0, 3);
}

/** How full something is, as a bar at the top of the page: `value` ("3 of 5 TB"), `note` ("2 TB free") and `pct` from 0 to 100. */
function sanitizeUsage(raw) {
  if (!isPlainObject(raw) || !Number.isFinite(raw.pct)) return null;
  const text = (value) => String(value || '').trim().slice(0, 40);
  if (!text(raw.value)) return null;
  return {
    label: text(raw.label) || 'Usage',
    value: text(raw.value),
    note: text(raw.note) || null,
    pct: Math.min(100, Math.max(0, raw.pct)),
    tone: ['warn', 'bad'].includes(raw.tone) ? raw.tone : null,
  };
}

function sanitizeLink(raw) {
  const url = isPlainObject(raw) ? sanitizeSafeWebUrl(raw.url) : null;
  const label = url && String(raw.label || '').trim().slice(0, 40);
  return label ? { label, url } : null;
}

/** What is wrong and what it means, shown above everything else. `status` is a shorter status text for the facts. */
function sanitizeAlert(raw) {
  const title = isPlainObject(raw) ? String(raw.title || '').trim().slice(0, 80) : '';
  if (!title) return null;
  return {
    title,
    text: raw.text ? String(raw.text).trim().slice(0, 200) : null,
    tone: raw.tone === 'warn' ? 'warn' : 'bad',
    status: raw.status ? String(raw.status).trim().slice(0, 40) : null,
    link: sanitizeLink(raw.link),
  };
}

export function sanitizeActionRef(raw) {
  if (!isPlainObject(raw)) return null;
  const action = String(raw.action || '').trim();
  if (!action || action.length > 100) return null;
  return {
    action,
    label: raw.label ? String(raw.label).trim().slice(0, 32) : null,
    confirm: raw.confirm === true,
  };
}

/** One setting with two or three options: a switch on the service's page, and the chosen option's icon in the sidebar. */
export function sanitizeChoice(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.options)) return null;
  const label = String(raw.label || '').trim().slice(0, 40);
  const options = raw.options.map((o) => {
    const ref = sanitizeActionRef(o);
    if (!ref?.label || !SAFE_ID_RE.test(o.id || '') || !ROW_ICONS.has(o.icon)) return null;
    return {
      ...ref,
      id: o.id,
      icon: o.icon,
      hint: o.hint ? String(o.hint).trim().slice(0, 100) : null,
      ...(o.confirmLabel ? { confirmLabel: String(o.confirmLabel).trim().slice(0, 32) } : {}),
    };
  }).filter(Boolean);
  if (!label || options.length < 2 || options.length > 3 || !options.some((o) => o.id === raw.value)) return null;
  // `inPanel`: it is changed in the app's remote panel, so the page leaves the switch out.
  return { label, value: raw.value, options, ...(raw.inPanel === true ? { inPanel: true } : {}) };
}

/** An app's remote panel: `id` names its files, hub/public/<id>-panel.js and .css. */
function sanitizePanel(raw) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !/^[a-z0-9]{1,32}$/.test(raw.id)) return null;
  return { id: raw.id, label: String(raw.label || '').trim().slice(0, 32) || 'Controls' };
}

/** A word next to the service in the sidebar, for a state worth seeing at a glance. `live` makes it green. */
function sanitizeTag(raw) {
  const label = isPlainObject(raw) ? String(raw.label || '').trim().slice(0, 12) : '';
  return label ? { label, live: raw.live === true } : null;
}

export function sanitizeServiceOutput(raw) {
  const icon = ALLOWED_ICONS.has(raw.icon) || SAFE_ICON_PATH_RE.test(String(raw.icon || ''))
    ? raw.icon
    : 'server';
  const url = sanitizeSafeWebUrl(raw.url);
  const startAction = sanitizeActionRef(raw.startAction);
  const stopAction = sanitizeActionRef(raw.stopAction);
  const extraActions = Array.isArray(raw.actions) ? raw.actions.map(sanitizeActionRef).filter(Boolean) : [];
  const sections = sanitizeSections(raw.sections);

  const id = String(raw.id);
  const rawParent = typeof raw.parentId === 'string' ? raw.parentId.trim() : '';
  const parentId = rawParent && PARENT_ID_RE.test(rawParent) && rawParent !== id ? rawParent : null;

  return {
    id,
    name: String(raw.name || raw.id),
    icon,
    ...(parentId ? { parentId } : {}),
    machineId: String(raw.machineId),
    machineName: raw.machineName ? String(raw.machineName) : null,
    description: raw.description ? String(raw.description) : null,
    running: Boolean(raw.running),
    streaming: Boolean(raw.streaming),
    active: Boolean(raw.active || raw.streaming),
    activeReason: raw.activeReason ? String(raw.activeReason) : null,
    blocksAutoShutdown: Boolean(raw.blocksAutoShutdown),
    browserOn: raw.browserOn !== undefined ? Boolean(raw.browserOn) : undefined,
    degraded: Boolean(raw.degraded),
    available: raw.available !== undefined ? Boolean(raw.available) : true,
    statusText: raw.statusText ? String(raw.statusText) : (raw.running ? 'Running' : 'Stopped'),
    tag: sanitizeTag(raw.tag),
    transition: raw.transition ? String(raw.transition) : null,
    detail: raw.detail ? String(raw.detail) : null,
    lastStreamAt: raw.lastStreamAt || null,
    url,
    busy: Boolean(raw.busy),
    startAction,
    stopAction,
    actions: extraActions,
    choice: sanitizeChoice(raw.choice),
    panel: sanitizePanel(raw.panel),
    link: sanitizeLink(raw.link),
    alert: sanitizeAlert(raw.alert),
    facts: sanitizeFacts(raw.facts),
    usage: sanitizeUsage(raw.usage),
    sections,
  };
}
