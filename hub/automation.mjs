const OFF_RULE = Object.freeze({ mode: 'off', minutes: null, shutdownAt: null, idleSince: null, triggered: false });
const OFF_VIEW = Object.freeze({ mode: 'off', minutes: null, remainingSec: null, pausedReason: null });

export function validateAutoShutdownInput(body, now = Date.now()) {
  const mode = String(body?.mode || 'off');
  if (mode === 'off') {
    return { ...OFF_RULE };
  }
  const minutes = Number(body?.minutes);
  if (!Number.isFinite(minutes) || !Number.isInteger(minutes)) {
    throw new Error('minutes must be a whole number.');
  }
  if (mode === 'countdown') {
    if (minutes < 1 || minutes > 480) throw new Error('Countdown minutes must be between 1 and 480.');
    return {
      mode: 'countdown',
      minutes,
      shutdownAt: now + minutes * 60_000,
      idleSince: null,
      triggered: false,
    };
  }
  if (mode === 'idle') {
    if (minutes < 1 || minutes > 240) throw new Error('Idle minutes must be between 1 and 240.');
    return {
      mode: 'idle',
      minutes,
      shutdownAt: null,
      idleSince: null,
      triggered: false,
    };
  }
  throw new Error('Auto-shutdown mode must be off, countdown, or idle.');
}

/**
 * Evaluates a PC auto-shutdown rule against the latest machine poll.
 * Pure function so Hub polling and unit tests share identical behavior.
 */
export function evaluateAutoShutdown(rule, machine, now = Date.now(), services = []) {
  if (!rule || rule.mode === 'off') {
    return { nextRule: { ...OFF_RULE }, view: { ...OFF_VIEW }, shouldShutdown: false };
  }

  if (!machine.online) {
    // Disarm once the machine is off after firing, or if a one-shot countdown was set.
    if (rule.triggered || rule.mode === 'countdown') {
      return { nextRule: { ...OFF_RULE }, view: { ...OFF_VIEW }, shouldShutdown: false };
    }
    return {
      nextRule: { ...rule, idleSince: null },
      view: { mode: rule.mode, minutes: rule.minutes, remainingSec: null, pausedReason: 'Offline' },
      shouldShutdown: false,
    };
  }

  if (rule.mode === 'countdown') {
    const remainingSec = Math.max(0, Math.ceil((rule.shutdownAt - now) / 1000));
    if (remainingSec <= 0) {
      return {
        nextRule: { ...rule, triggered: true },
        view: { mode: 'countdown', minutes: rule.minutes, remainingSec: 0, pausedReason: null },
        shouldShutdown: !rule.triggered,
      };
    }
    return {
      nextRule: rule,
      view: { mode: 'countdown', minutes: rule.minutes, remainingSec, pausedReason: null },
      shouldShutdown: false,
    };
  }

  if (rule.mode === 'idle') {
    const blockingSvc = Array.isArray(services)
      ? services.find((s) => s.machineId === machine.id && s.blocksAutoShutdown && (s.active || s.streaming))
      : null;
    const streaming = Boolean(machine.lumex?.browserReady && (machine.gpu?.encPct || 0) >= 5);
    let pausedReason = null;
    if (blockingSvc) pausedReason = blockingSvc.activeReason || (blockingSvc.streaming ? 'Streaming' : blockingSvc.name || 'Service active');
    else if (streaming) pausedReason = 'Streaming';
    else if (machine.sys && machine.sys.locked === false) pausedReason = 'At desk';
    else if ((machine.gpu?.utilPct || 0) >= 15 || (machine.sys?.cpuPct || 0) >= 25) pausedReason = 'Active';

    if (pausedReason) {
      return {
        nextRule: { ...rule, idleSince: null },
        view: { mode: 'idle', minutes: rule.minutes, remainingSec: rule.minutes * 60, pausedReason },
        shouldShutdown: false,
      };
    }

    const since = rule.idleSince ?? now;
    const remainingSec = Math.max(0, Math.ceil(rule.minutes * 60 - (now - since) / 1000));
    if (remainingSec <= 0) {
      return {
        nextRule: { ...rule, idleSince: since, triggered: true },
        view: { mode: 'idle', minutes: rule.minutes, remainingSec: 0, pausedReason: null },
        shouldShutdown: !rule.triggered,
      };
    }
    return {
      nextRule: { ...rule, idleSince: since },
      view: { mode: 'idle', minutes: rule.minutes, remainingSec, pausedReason: null },
      shouldShutdown: false,
    };
  }

  return { nextRule: { ...OFF_RULE }, view: { ...OFF_VIEW }, shouldShutdown: false };
}
