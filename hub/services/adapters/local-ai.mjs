const gb = (mib) => Math.round((mib / 1024) * 10) / 10;
const modelName = (name) => name?.replace(/-/g, ' ') || null; // "Qwen3.5-9B"

function untilText(seconds) {
  return seconds < 60 ? 'under 1 min' : `${Math.round(seconds / 60)} min`;
}

/** The whole card, since what other programs use decides which model fits. Agents before v10 don't report it. */
function gpuMemory(gpu) {
  if (!gpu?.memTotalMiB) return null;
  const { memUsedMiB: used, memTotalMiB: total } = gpu;
  return { label: 'GPU memory', value: `${gb(used)} of ${gb(total)} GB GPU memory`, note: `${gb(Math.max(0, total - used))} GB free`, pct: Math.round((used / total) * 100) };
}

/** Why there is nothing to show, or null when the PC agent got an answer. */
function problem(m, ai) {
  const name = m?.name || 'The PC';
  if (!m?.online) return { statusText: m?.waking ? 'PC is waking…' : 'Offline', note: `${name} is offline.` };
  if (ai === undefined) return { statusText: 'Status unknown', degraded: true, note: `Update the PC agent on ${name} to see this.` };
  if (ai) return null;
  if (m.wsl?.running === false) return { statusText: 'WSL is off', note: 'It runs in WSL, which is off.' };
  return { statusText: 'Not running', note: 'media-ai isn\'t answering in WSL. Start it there with: media-ai start' };
}

/** The local LLM in media-ai (services/media-ai in the root repo), as the PC agent reads it. It loads and unloads by itself, so the only control is unloading it early. */
export default {
  id: 'local-ai',

  async probe(spec, { machine: m }) {
    const ai = m?.localAi;
    const base = {
      id: spec.id,
      name: spec.name,
      icon: spec.icon,
      machineId: spec.machineId,
      machineName: m?.name || spec.machineId,
      description: spec.description,
      blocksAutoShutdown: spec.blocksAutoShutdown,
      url: spec.url,
    };
    const wrong = problem(m, ai);
    if (wrong) {
      const { statusText, degraded = false, note } = wrong;
      return { ...base, running: false, degraded, available: Boolean(m?.online), statusText, sections: [{ id: 'used-by', title: 'Used by', rows: [], emptyNote: note }] };
    }

    const { working } = ai;
    const state = working ? (ai.loaded ? 'Working' : 'Loading') : ai.loaded ? 'Loaded' : ai.ready ? 'Idle' : 'Not ready';
    const usedBy = ai.usedBy || [];
    const now = working && { kind: 'status', label: working.app, sub: working.task, ok: true, value: 'Now' };
    const model = modelName(ai.model);

    return {
      ...base,
      running: ai.ready,
      degraded: !ai.ready,
      active: Boolean(working),
      activeReason: working ? 'Local AI is working' : null,
      statusText: working ? `${state} · ${working.app}` : state,
      tag: { label: state, live: Boolean(working) },
      alert: ai.ready ? null : { title: 'The language model can\'t start', text: 'It may be turned off, or its Docker image or model is missing. In WSL, run: media-ai install-llm', tone: 'warn', status: state },
      usage: gpuMemory(m.gpu),
      // Agents before v11 can't.
      actions: (ai.loaded || ai.whisperLoaded) && m.agentVersion >= 11 ? [{ action: `service:${spec.id}:unload`, label: 'Free GPU memory' }] : [],
      facts: [
        model && { label: 'Model', value: model },
        !working && ai.loaded && ai.unloadsInSec !== null && { label: 'Unloads in', value: untilText(ai.unloadsInSec) },
        !working && usedBy[0] && { label: 'Last used', at: usedBy[0].at },
      ].filter(Boolean),
      sections: [
        {
          id: 'used-by',
          title: 'Used by',
          rows: [now, ...usedBy.filter((u) => u.app !== working?.app).map((u) => ({ kind: 'time', label: u.app, sub: u.task, at: u.at }))].filter(Boolean),
          emptyNote: ai.usedBy ? 'No app has used it yet.' : 'Restart media-ai in WSL to see which apps use it.',
        },
        {
          id: 'gpu',
          title: 'On the GPU',
          rows: [
            { kind: 'status', label: model || 'Language model', sub: 'Text', ok: ai.loaded, value: ai.loaded ? 'Loaded' : 'Not loaded' },
            { kind: 'status', label: 'Whisper', sub: 'Speech. Only one of them is loaded at a time', ok: ai.whisperLoaded, value: ai.whisperLoaded ? 'Loaded' : 'Not loaded' },
          ],
        },
      ],
    };
  },

  async action(spec, op, { machineCfg, fetchJson, invalidateCache }) {
    if (op !== 'unload') return { status: 400, data: { error: `Unsupported action: ${op}` } };
    const res = await fetchJson(`${machineCfg.agentUrl.replace(/\/+$/, '')}/api/local-ai/unload`, { method: 'POST', body: {}, timeoutMs: 40_000 });
    invalidateCache();
    if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || `${machineCfg.name || 'The PC'} isn't answering.` } };
    const names = (res.data?.unloaded || []).map(modelName);
    return { status: 200, data: { ok: true, message: names.length ? `${names.join(' and ')} unloaded.` : 'Nothing was loaded.' } };
  },
};
