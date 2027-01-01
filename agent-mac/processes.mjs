// Process matching shared by the Mac collector and the Hub.
// Collectors report every running process as [{ name, pct }], one entry per name.

const round1 = (n) => Math.round(n * 10) / 10;

/** Names match exactly, ignoring case and a trailing ".exe". */
export function processKey(name) {
  return String(name ?? '').trim().replace(/\.exe$/i, '').toLowerCase();
}

/** Sums the CPU share of processes that share a name. Idle (0%) processes are kept. */
export function aggregateProcesses(entries) {
  const byKey = new Map();
  for (const entry of entries || []) {
    const key = processKey(entry?.name);
    if (!key) continue;
    const pct = Number(entry.pct);
    const add = Number.isFinite(pct) && pct > 0 ? pct : 0;
    const seen = byKey.get(key);
    if (seen) seen.pct += add;
    else byKey.set(key, { name: String(entry.name).trim(), pct: add });
  }
  return [...byKey.values()]
    .map((p) => ({ name: p.name, pct: round1(p.pct) }))
    .sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name));
}

/**
 * Live state for each pinned name, in pin order.
 * `processes` must be the full list. Pass null when only a partial list exists (offline machine or
 * older agent): names missing from `partial` then get running: null (unknown), never a false "stopped".
 */
export function resolvePinned(pins, processes, partial = []) {
  const known = new Map((processes || partial || []).map((p) => [processKey(p.name), p]));
  return (pins || []).map((name) => {
    const hit = known.get(processKey(name));
    if (hit) return { name, running: true, pct: hit.pct };
    return { name, running: processes ? false : null, pct: null };
  });
}

// Kernel bookkeeping on Windows, not something you'd act on. Still pinnable.
const HIDDEN_FROM_TOP = new Set(['memory compression']);

/** The busiest processes that aren't pinned. */
export function topUnpinned(processes, pins, limit = 8) {
  const pinned = new Set((pins || []).map(processKey));
  return (processes || [])
    .filter((p) => p.pct > 0 && !pinned.has(processKey(p.name)) && !HIDDEN_FROM_TOP.has(processKey(p.name)))
    .slice(0, limit);
}
