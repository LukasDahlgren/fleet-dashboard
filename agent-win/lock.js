'use strict';

// Whether this PC is locked, and locking it again after Fleet unlocked it for someone watching from afar.
// The Hub renews a hold while they watch. When it stops, for any reason, the PC locks by itself.

const HOLD_SEC = 90;
// Viewers renew every 15 s and may type until they leave. Input later than that comes from someone else.
const RENEW_SEC = 15;
const STATE_TTL_MS = 1000;

const IDLE_SCRIPT = `Add-Type 'using System;using System.Runtime.InteropServices;public static class FleetIdle{
[StructLayout(LayoutKind.Sequential)]struct L{public uint s;public uint t;}
[DllImport("user32.dll")]static extern bool GetLastInputInfo(ref L l);
public static uint Sec(){var l=new L();l.s=8;if(!GetLastInputInfo(ref l))return 0;return unchecked((uint)Environment.TickCount-l.t)/1000;}}'
[FleetIdle]::Sec()`;

/** `run(cmd, args, timeoutMs)` resolves to { ok, stdout }. */
function createLock({ run, holdSec = HOLD_SEC, renewSec = RENEW_SEC }) {
  let cache = { at: 0, locked: null };
  let timer = null;

  /** True, false, or null when Windows doesn't say. */
  async function isLocked() {
    if (Date.now() - cache.at < STATE_TTL_MS) return cache.locked;
    const res = await run('tasklist.exe', ['/FI', 'IMAGENAME eq LogonUI.exe', '/FO', 'CSV', '/NH'], 5000);
    cache = { at: Date.now(), locked: res.ok ? /"LogonUI\.exe"/i.test(res.stdout) : null };
    return cache.locked;
  }

  async function lock() {
    cache.at = 0;
    return (await run('rundll32.exe', ['user32.dll,LockWorkStation'], 5000)).ok;
  }

  async function expire() {
    timer = null;
    if (await isLocked()) return;
    const res = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', IDLE_SCRIPT], 15_000);
    const idle = res.ok ? Number.parseInt(res.stdout.trim(), 10) : NaN;
    // Someone is using it, so it is theirs now. When Windows doesn't say, it locks.
    if (idle < holdSec - renewSec) return;
    await lock();
  }

  return {
    async state() {
      return { locked: await isLocked(), held: timer !== null };
    },
    hold() {
      clearTimeout(timer);
      timer = setTimeout(() => void expire().catch(() => {}), holdSec * 1000);
      timer.unref?.();
    },
  };
}

module.exports = { createLock };
