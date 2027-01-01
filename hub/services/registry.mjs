import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sanitizeServiceOutput, validateServicesConfig } from './schema.mjs';
import { evaluateDeclarativeService, runControl } from './drivers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADAPTERS_DIR = path.join(__dirname, 'adapters');

const SAFE_ADAPTER_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export async function loadAdapter(adapterName) {
  if (!SAFE_ADAPTER_RE.test(String(adapterName || ''))) {
    throw new Error(`Invalid adapter name: "${adapterName}"`);
  }
  const fullPath = path.join(ADAPTERS_DIR, `${adapterName}.mjs`);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Adapter not found: hub/services/adapters/${adapterName}.mjs`);
  }
  const mod = await import(pathToFileURL(fullPath).href);
  const adapter = mod.default || mod;
  if (!adapter || typeof adapter.probe !== 'function') {
    throw new Error(`Adapter "${adapterName}" must export a probe(spec, ctx) function.`);
  }
  return adapter;
}

export function buildEffectiveServiceSpecs(config) {
  const machines = Array.isArray(config?.machines) ? config.machines : [];
  const { services, warnings } = validateServicesConfig(config?.services, { machines });
  const specs = [...services];

  // Lumex is a service: it appears when listed in config.services. This install already
  // names it with lumexUrl, so keep that machine's Lumex without attaching it to every PC.
  for (const m of machines) {
    if (m.type !== 'remote-win' || !m.lumexUrl) continue;
    const legacyId = `${m.id}:lumex-browser`;
    const hasExplicitLumex = specs.some(
      (s) => s.machineId === m.id && (s.adapter === 'lumex' || s.id === legacyId || s.id === 'lumex')
    );
    if (!hasExplicitLumex) {
      specs.unshift({
        id: legacyId,
        name: 'Lumex',
        machineId: m.id,
        icon: 'lumex',
        url: m.lumexUrl,
        port: null,
        description: null,
        enabled: true,
        probes: [],
        control: null,
        adapter: 'lumex',
        adapterConfig: {},
        blocksAutoShutdown: true,
        updateApp: 'lumex',
      });
    }
  }

  return { specs: specs.filter((s) => s.enabled !== false), warnings };
}

export function createServiceRegistry({
  config,
  fetchJson,
  sendWakeOnLan,
  invalidateCache,
  wakePollMs = 2500,
  wakeTimeoutMs = 180_000,
  run,
  isTcpPortOpen,
  dropDeviceFor,
} = {}) {
  const { specs, warnings } = buildEffectiveServiceSpecs(config);
  for (const w of warnings) {
    console.warn(`[fleet-dashboard] Service config warning: ${w}`);
  }

  const adapterCache = new Map(); // adapterName -> Promise<adapter>
  const activeTransitions = new Map(); // serviceId -> 'starting' | 'closing' | 'waking' | 'restarting' | string
  const wakeJobs = new Map(); // serviceId -> { phase: 'waking' | 'starting', machineId, startedAt, cancelled }
  const inFlightAction = new Set(); // serviceId

  function getAdapter(name) {
    if (!adapterCache.has(name)) {
      adapterCache.set(name, loadAdapter(name));
    }
    return adapterCache.get(name);
  }

  function findMachineCfg(machineId) {
    return (config?.machines || []).find((m) => m.id === machineId) || null;
  }

  function findSpec(serviceId) {
    return specs.find((s) => s.id === serviceId) || null;
  }

  function getWakePhaseForMachine(machineId) {
    for (const job of wakeJobs.values()) {
      if (job.machineId === machineId) return job.phase;
    }
    return null;
  }

  function getLumexTransitionForMachine(machineId) {
    const spec = specs.find((s) => s.machineId === machineId && s.adapter === 'lumex');
    if (!spec) return null;
    return activeTransitions.get(spec.id) || null;
  }

  function cancelWakeJob(serviceId) {
    const existing = wakeJobs.get(serviceId);
    if (existing) {
      existing.cancelled = true;
      wakeJobs.delete(serviceId);
    }
  }

  function cancelWakeJobsForMachine(machineId) {
    for (const [serviceId, job] of wakeJobs.entries()) {
      if (job.machineId === machineId) {
        job.cancelled = true;
        wakeJobs.delete(serviceId);
      }
    }
  }

  async function startWakeJobForService(spec, machineCfg, { checkReady, onAwake }) {
    if (wakeJobs.has(spec.id)) return false;
    const job = { phase: 'waking', machineId: machineCfg.id, startedAt: Date.now(), cancelled: false };
    wakeJobs.set(spec.id, job);
    const baseUrl = machineCfg.agentUrl.replace(/\/+$/, '');

    void (async () => {
      try {
        const deadline = Date.now() + wakeTimeoutMs;
        while (!job.cancelled && Date.now() < deadline) {
          const probe = await fetchJson(`${baseUrl}/api/status`, { timeoutMs: 2500 });
          if (job.cancelled) return;
          if (probe.ok && probe.data) {
            if (checkReady && checkReady(probe.data)) return;
            job.phase = 'starting';
            invalidateCache?.();
            if (wakePollMs >= 1000) await new Promise((r) => setTimeout(r, 1500));
            if (job.cancelled) return;
            await onAwake();
            return;
          }
          await new Promise((r) => setTimeout(r, wakePollMs));
        }
      } catch (err) {
        console.error(`[fleet-dashboard] Wake & Start error for service ${spec.id}:`, err);
      } finally {
        if (wakeJobs.get(spec.id) === job) {
          wakeJobs.delete(spec.id);
        }
        invalidateCache?.();
      }
    })();

    return true;
  }

  async function collectServices(machines, { forceFresh = false } = {}) {
    const machineMap = new Map(machines.map((m) => [m.id, m]));

    const settled = await Promise.allSettled(
      specs.map(async (spec) => {
        const machine = machineMap.get(spec.machineId);
        if (!machine) {
          return sanitizeServiceOutput({
            id: spec.id,
            name: spec.name,
            icon: spec.icon,
            machineId: spec.machineId,
            machineName: spec.machineId,
            running: false,
            degraded: false,
            statusText: 'Unknown host',
            url: spec.url,
            sections: [],
          });
        }

        const wakePhase = wakeJobs.get(spec.id)?.phase || null;
        const transition = wakePhase || activeTransitions.get(spec.id) || null;
        const busy = inFlightAction.has(spec.id) || Boolean(transition);
        const ctx = {
          machine,
          machineCfg: findMachineCfg(spec.machineId),
          transition,
          wakePhase,
          busy,
          forceFresh,
          fetchJson,
          run,
          isTcpPortOpen,
          dropDeviceFor,
        };

        let raw;
        if (spec.adapter) {
          const adapter = await getAdapter(spec.adapter);
          raw = await adapter.probe(spec, ctx);
        } else {
          raw = await evaluateDeclarativeService(spec, ctx);
        }
        return sanitizeServiceOutput({ ...raw, id: spec.id, machineId: spec.machineId });
      })
    );

    return settled.map((res, idx) => {
      if (res.status === 'fulfilled') return res.value;
      const spec = specs[idx];
      const machine = machineMap.get(spec.machineId);
      console.error(`[fleet-dashboard] Service probe failed for ${spec.id}:`, res.reason);
      return sanitizeServiceOutput({
        id: spec.id,
        name: spec.name,
        icon: spec.icon,
        machineId: spec.machineId,
        machineName: machine?.name || spec.machineId,
        running: false,
        degraded: true,
        statusText: 'Probe error',
        url: spec.url,
        sections: [
          {
            id: 'error',
            title: 'Status',
            rows: [],
            emptyNote: 'Health check failed. See Hub logs for details.',
          },
        ],
      });
    }).map((svc, idx) => ({
      ...svc,
      category: specs[idx].category || 'service',
      ...(specs[idx].updateApp ? { updateApp: specs[idx].updateApp } : {}),
      ...(specs[idx].parent ? { parentId: specs[idx].parent } : {}),
    }));
  }

  /**
   * Resolves a machine-scoped or service-scoped action string.
   * Supports:
   *   - "service:<serviceId>:<op>" (generic, works with existing Fleet.app too)
   *   - "lumex-start" | "lumex-stop" | "lumex-wake-start" (backwards-compatible)
   */
  function parseServiceAction(machineId, actionName) {
    const str = String(actionName || '');
    if (str === 'lumex-start' || str === 'lumex-stop' || str === 'lumex-wake-start') {
      const spec = specs.find((s) => s.machineId === machineId && s.adapter === 'lumex');
      if (!spec) return null;
      const op = str === 'lumex-start' ? 'start' : str === 'lumex-stop' ? 'stop' : 'wake-start';
      return { spec, op };
    }
    if (str.startsWith('service:')) {
      const rest = str.slice('service:'.length);
      const lastColon = rest.lastIndexOf(':');
      if (lastColon <= 0 || lastColon === rest.length - 1) return null;
      const serviceId = rest.slice(0, lastColon);
      const op = rest.slice(lastColon + 1);
      const spec = findSpec(serviceId);
      if (!spec || (machineId && spec.machineId !== machineId)) return null;
      return { spec, op };
    }
    return null;
  }

  async function executeServiceAction(spec, op, body = {}) {
    const machineCfg = findMachineCfg(spec.machineId);
    if (!machineCfg) {
      return { status: 404, data: { error: `Unknown machine: ${spec.machineId}` } };
    }

    if (inFlightAction.has(spec.id) && op !== 'stop') {
      return { status: 409, data: { error: `${spec.name} is already busy.` } };
    }

    const setTransition = (val) => {
      if (val) activeTransitions.set(spec.id, val);
      else activeTransitions.delete(spec.id);
    };

    inFlightAction.add(spec.id);
    try {
      if (spec.adapter) {
        const adapter = await getAdapter(spec.adapter);
        if (typeof adapter.action !== 'function') {
          return { status: 400, data: { error: `${spec.name} does not support control actions.` } };
        }
        return await adapter.action(spec, op, {
          machineCfg,
          body,
          fetchJson,
          sendWakeOnLan,
          run,
          isTcpPortOpen,
          setTransition,
          invalidateCache: () => invalidateCache?.(),
          cancelWakeJob: () => cancelWakeJob(spec.id),
          startWakeJob: (opts) => startWakeJobForService(spec, machineCfg, opts),
        });
      }

      if (!spec.control) {
        return { status: 400, data: { error: `${spec.name} is monitoring-only.` } };
      }

      if (op === 'wake-start') {
        if (!spec.control.wakeOnStart || !machineCfg.macAddress) {
          return { status: 400, data: { error: `Wake & Start is not enabled for ${spec.name}.` } };
        }
        const started = await startWakeJobForService(spec, machineCfg, {
          onAwake: async () => {
            setTransition('starting');
            try {
              await runControl(spec.control, 'start', { run });
            } finally {
              setTransition(null);
            }
          },
        });
        if (started) {
          await sendWakeOnLan(machineCfg.macAddress);
          invalidateCache?.();
        }
        return { status: 200, data: { ok: true, phase: 'waking', message: `Waking ${machineCfg.name} and starting ${spec.name}…` } };
      }

      if (!['start', 'stop', 'restart'].includes(op)) {
        return { status: 400, data: { error: `Unsupported service action: ${op}` } };
      }
      if (op === 'restart' && !spec.control.allowRestart) {
        return { status: 400, data: { error: `Restart is not enabled for ${spec.name}.` } };
      }

      if (op === 'stop') cancelWakeJob(spec.id);
      setTransition(op === 'start' ? 'starting' : op === 'stop' ? 'closing' : 'restarting');
      try {
        const res = await runControl(spec.control, op, { run });
        invalidateCache?.();
        if (!res.ok) return { status: res.status || 500, data: { error: res.error } };
        return { status: 200, data: { ok: true, message: res.message } };
      } finally {
        setTransition(null);
      }
    } finally {
      inFlightAction.delete(spec.id);
    }
  }

  /** Reads an app's remote panel, or passes an action on to the app. Null when the service has no panel. */
  async function remotePanel(spec, action = null) {
    const adapter = spec.adapter ? await getAdapter(spec.adapter) : null;
    const machineCfg = findMachineCfg(spec.machineId);
    if (typeof adapter?.panel !== 'function' || !machineCfg?.agentUrl) return null;
    return adapter.panel(spec, action, { machineCfg, fetchJson, invalidateCache: () => invalidateCache?.() });
  }

  return {
    specs,
    warnings,
    findSpec,
    remotePanel,
    collectServices,
    parseServiceAction,
    executeServiceAction,
    getWakePhaseForMachine,
    getLumexTransitionForMachine,
    cancelWakeJobsForMachine,
    hasActiveTransitions: () => activeTransitions.size > 0 || wakeJobs.size > 0,
  };
}
