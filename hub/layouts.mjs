// What each part of the UI shows and in what order. The Hub only stores ids and simple options: it never
// needs to know what they stand for, so pages can offer new things to arrange without changes here.
export const MAX_LAYOUTS = 200;
export const MAX_LAYOUT_IDS = 200;
export const MAX_LAYOUT_ID_LENGTH = 300; // app ids are paths
export const MAX_LAYOUT_OPTIONS = 30;
export const MAX_LAYOUT_BODY = 64 * 1024;

const SURFACE_RE = /^[a-z][a-z0-9:_-]{0,119}$/i;
const OPTION_RE = /^[a-z][a-zA-Z0-9_-]{0,39}$/;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function cleanIds(list, field) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`${field} must be a list.`);
  if (list.length > MAX_LAYOUT_IDS) throw new Error(`${field} can have at most ${MAX_LAYOUT_IDS} items.`);
  for (const id of list) {
    if (typeof id !== 'string' || !id || id.length > MAX_LAYOUT_ID_LENGTH || /\p{Cc}/u.test(id)) throw new Error(`${field} has an invalid id.`);
  }
  return [...new Set(list)];
}

function cleanOptions(options) {
  if (options === undefined) return {};
  if (!isPlainObject(options)) throw new Error('options must be an object.');
  const entries = Object.entries(options);
  if (entries.length > MAX_LAYOUT_OPTIONS) throw new Error(`options can have at most ${MAX_LAYOUT_OPTIONS} entries.`);
  for (const [key, value] of entries) {
    const ok = typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= 100 && !/\p{Cc}/u.test(value));
    if (!OPTION_RE.test(key) || !ok) throw new Error(`Invalid option: ${key.slice(0, 40)}`);
  }
  return Object.fromEntries(entries);
}

/** Returns a cleaned { surface, layout }, or throws with a readable message. `layout` is null when it's back to the default. */
export function validateLayout(input) {
  if (!isPlainObject(input) || typeof input.surface !== 'string' || !SURFACE_RE.test(input.surface)) {
    throw new Error('Expected { surface, order, hidden, options }.');
  }
  const layout = { order: cleanIds(input.order, 'order'), hidden: cleanIds(input.hidden, 'hidden'), options: cleanOptions(input.options) };
  const isDefault = !layout.order.length && !layout.hidden.length && !Object.keys(layout.options).length;
  return { surface: input.surface, layout: isDefault ? null : layout };
}

/** Layouts read back from disk. Damaged ones are skipped, so that part of the UI just shows its default. */
export function readLayouts(stored) {
  const layouts = {};
  if (!isPlainObject(stored)) return layouts;
  for (const [surface, raw] of Object.entries(stored).slice(0, MAX_LAYOUTS)) {
    try {
      const { layout } = validateLayout({ ...raw, surface });
      if (layout) layouts[surface] = layout;
    } catch { /* skipped */ }
  }
  return layouts;
}
