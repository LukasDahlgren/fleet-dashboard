/**
 * Built-in Tier 2 adapter for Lumex Browser Sharing on a Windows PC host.
 * Also serves as the reference adapter for custom multi-component services.
 */
export default {
  id: 'lumex',

  async probe(spec, ctx) {
    const m = ctx.machine;
    const lx = m?.lumex || {};
    const wakePhase = ctx.wakePhase || m?.wakeStartPhase || null;
    const transition = wakePhase || ctx.transition || m?.lumexTransition || null;
    const streaming = Boolean(m?.online && lx.browserReady && (m.gpu?.encPct || 0) >= 5);
    const last = lx.lastStream || null;

    // Already waking from the power button: starting Lumex now just queues it behind the wake.
    const hostWaking = Boolean(!m?.online && m?.waking);

    let statusText = hostWaking ? 'PC is waking…' : 'Offline';
    if (transition === 'waking') {
      statusText = 'Waking PC…';
    } else if (transition === 'starting') {
      statusText = 'Starting…';
    } else if (transition === 'closing') {
      statusText = 'Closing…';
    } else if (m?.online) {
      if (lx.browserReady) {
        statusText = streaming ? 'Browser on · Streaming' : 'Browser on';
      } else if (lx.appRunning) {
        statusText = 'App on · Browser off';
      } else {
        statusText = 'Browser off';
      }
    }

    const startAction = transition
      ? null
      : m?.online && !lx.browserReady
        ? { action: 'lumex-start', label: 'Start', confirm: false }
        : !m?.online && m?.macAddress
          ? { action: 'lumex-wake-start', label: hostWaking ? 'Start when ready' : 'Wake & Start', confirm: false }
          : null;

    const stopAction = m?.online && (lx.browserReady || lx.appRunning) && !transition
      ? { action: 'lumex-stop', label: 'Quit', confirm: true }
      : null;

    const sections = [];

    if (m?.online) {
      sections.push({
        id: 'svc-components',
        title: 'Browser sharing',
        column: 1,
        rows: [
          {
            kind: 'status',
            label: 'Browser share',
            ok: Boolean(lx.browserReady),
            value: lx.browserReady ? 'Live' : 'Off',
          },
          {
            kind: 'status',
            label: 'Lumex app',
            ok: Boolean(lx.appRunning),
            value: lx.appRunning ? 'Running' : 'Off',
          },
          {
            kind: 'status',
            label: 'Port 47102',
            ok: typeof lx.browserListening === 'boolean' ? lx.browserListening : null,
            value: lx.browserListening === true ? 'Open' : lx.browserListening === false ? 'Closed' : '–',
          },
          {
            kind: 'status',
            label: 'Gateway',
            ok: typeof lx.gatewayRunning === 'boolean' ? lx.gatewayRunning : null,
            value: lx.gatewayRunning === true ? 'Running' : lx.gatewayRunning === false ? 'Off' : '–',
          },
          {
            kind: 'status',
            label: 'Caddy',
            ok: typeof lx.caddyRunning === 'boolean' ? lx.caddyRunning : null,
            value: lx.caddyRunning === true ? 'Running' : lx.caddyRunning === false ? 'Off' : '–',
          },
        ],
      });
    } else {
      sections.push({
        id: 'svc-components',
        title: 'Browser sharing',
        column: 1,
        rows: [],
        emptyNote: m
          ? hostWaking
            ? `${m.name} is waking. Use Start when ready to launch Lumex browser sharing once it is on.`
            : `${m.name} is offline. Use Wake & Start to power it on and launch Lumex browser sharing.`
          : 'Host is offline.',
      });
    }

    if (streaming || last || m?.online) {
      const streamRows = [];
      if (streaming) {
        streamRows.push({ kind: 'status', label: 'Session', ok: true, value: 'Streaming' });
      }
      if (last?.mode) {
        streamRows.push({ kind: 'kv', label: 'Playback', value: last.mode });
      }
      if (last?.variant) {
        streamRows.push({ kind: 'kv', label: 'Quality', value: last.variant });
      }
      if (last?.at) {
        streamRows.push({ kind: 'time', label: 'Last stream', at: last.at });
      }
      sections.push({
        id: 'svc-stream',
        title: 'Stream',
        column: 2,
        rows: streamRows,
        emptyNote: streamRows.length === 0 ? 'No recent stream recorded.' : null,
      });
    }

    return {
      id: spec.id,
      name: spec.name || 'Lumex',
      icon: spec.icon || 'lumex',
      machineId: m.id,
      machineName: m.name,
      running: Boolean(m?.online && lx.browserReady && transition !== 'closing'),
      streaming,
      active: streaming,
      activeReason: streaming ? 'Streaming' : null,
      blocksAutoShutdown: true,
      browserOn: Boolean(m?.online && lx.browserReady),
      degraded: Boolean(m?.online && !lx.browserReady && lx.appRunning && !transition),
      available: Boolean(m?.online || m?.macAddress),
      statusText,
      transition,
      detail: null,
      lastStreamAt: last?.at || null,
      url: spec.url || m?.lumexUrl || null,
      busy: Boolean(m?.lumexBusy || ctx.busy || transition),
      startAction,
      stopAction,
      actions: [],
      sections,
    };
  },

  async action(spec, op, ctx) {
    const { machineCfg, fetchJson, sendWakeOnLan, setTransition, startWakeJob, cancelWakeJob, invalidateCache } = ctx;
    const baseUrl = machineCfg.agentUrl.replace(/\/+$/, '');

    if (op === 'wake-start') {
      const quickCheck = await fetchJson(`${baseUrl}/api/status`, { timeoutMs: 1200 });
      if (quickCheck.ok && quickCheck.data) {
        setTransition('starting');
        try {
          const res = await fetchJson(`${baseUrl}/api/lumex`, {
            method: 'POST',
            body: { action: 'start-browser' },
            timeoutMs: 32_000,
          });
          invalidateCache();
          if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || 'Lumex start failed.' } };
          return { status: 200, data: res.data };
        } finally {
          setTransition(null);
        }
      }
      if (!machineCfg.macAddress) {
        return { status: 400, data: { error: 'No MAC address configured for this machine.' } };
      }
      const started = await startWakeJob({
        checkReady: (data) => Boolean(data?.lumex?.browserReady),
        onAwake: async () => {
          setTransition('starting');
          try {
            await fetchJson(`${baseUrl}/api/lumex`, {
              method: 'POST',
              body: { action: 'start-browser' },
              timeoutMs: 32_000,
            });
          } finally {
            setTransition(null);
          }
        },
      });
      if (started) {
        await sendWakeOnLan(machineCfg.macAddress);
        invalidateCache();
      }
      return { status: 200, data: { ok: true, phase: 'waking', message: `Waking ${machineCfg.name} and starting Lumex…` } };
    }

    if (op === 'start' || op === 'stop') {
      if (op === 'stop') cancelWakeJob();
      const sub = op === 'start' ? 'start-browser' : 'stop-browser';
      setTransition(op === 'start' ? 'starting' : 'closing');
      try {
        const res = await fetchJson(`${baseUrl}/api/lumex`, {
          method: 'POST',
          body: { action: sub },
          timeoutMs: 32_000,
        });
        invalidateCache();
        if (!res.ok) return { status: res.status || 502, data: { error: res.data?.error || res.error || 'Lumex action failed.' } };
        return { status: 200, data: res.data };
      } finally {
        setTransition(null);
      }
    }

    return { status: 400, data: { error: `Unsupported Lumex action: ${op}` } };
  },
};
