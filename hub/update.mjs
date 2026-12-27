// Runs scripts/build-fleet.sh --hub for the Update button in the sidebar.
//
// The script restarts this Hub and Fleet.app, so it runs in its own process group, which launchd leaves
// alone when it stops the Hub, and writes to a file instead of to us.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** The line that says what went wrong: the first compiler error, or else the last line. */
export function failureLine(log) {
  const lines = log.split('\n').map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /\berror:/.test(line)) || lines.at(-1) || 'No output.').slice(0, 200);
}

export function createUpdater({ script, logPath }) {
  let running = false;
  let error = null;

  const finish = (message) => {
    running = false;
    error = message;
    if (message) console.error(`[update] ${message} Log: ${logPath}`);
  };

  return {
    status: () => ({ running, error }),
    /** False when an update is already running. */
    start() {
      if (running) return false;
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const log = fs.openSync(logPath, 'w');
      try {
        const child = spawn(script, ['--hub'], { detached: true, stdio: ['ignore', log, log] });
        running = true;
        error = null;
        child.once('error', (err) => finish(`Could not start: ${err.message}`));
        child.once('exit', (code) => {
          finish(code === 0 ? null : failureLine(fs.readFileSync(logPath, 'utf8')));
        });
        child.unref();
      } finally {
        fs.closeSync(log);
      }
      return true;
    },
  };
}
