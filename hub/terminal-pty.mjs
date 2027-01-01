// Starts a login shell on a PTY using tools already on the machine. Node has no built-in PTY, so this
// uses python3 when it is there, then `script`, then plain pipes.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PYTHON_PTY = `
import os, sys, pty, select, struct, fcntl, termios, json, signal
shell, cols, rows, cwd = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
pid, fd = pty.fork()
if pid == 0:
    try:
        os.chdir(cwd)
    except OSError:
        pass
    os.environ['TERM'] = 'xterm-256color'
    os.environ['COLORTERM'] = 'truecolor'
    os.environ['COLUMNS'] = str(cols)
    os.environ['LINES'] = str(rows)
    os.execv(shell, [shell, '-l'])
def set_size(c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
set_size(cols, rows)
ctrl = 3
for n in (fd, 0, ctrl):
    try:
        os.set_blocking(n, False)
    except OSError:
        pass
buf = b''
while True:
    try:
        ready, _, _ = select.select([fd, 0, ctrl], [], [], 0.5)
    except (OSError, ValueError):
        break
    if fd in ready:
        try:
            data = os.read(fd, 8192)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        try:
            data = os.read(0, 8192)
        except OSError:
            data = b''
        if data:
            os.write(fd, data)
    if ctrl in ready:
        try:
            chunk = os.read(ctrl, 1024)
        except OSError:
            chunk = b''
        buf += chunk
        while b'\\n' in buf:
            line, buf = buf.split(b'\\n', 1)
            try:
                msg = json.loads(line)
                if 'resize' in msg:
                    set_size(int(msg['resize'][0]), int(msg['resize'][1]))
                    os.kill(pid, signal.SIGWINCH)
            except Exception:
                pass
    try:
        waited = os.waitpid(pid, os.WNOHANG)
        if waited[0] == pid:
            break
    except ChildProcessError:
        break
`;

function exists(file) {
  try { return fs.existsSync(file); } catch { return false; }
}

function which(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    const file = path.join(dir, name);
    if (exists(file)) return file;
  }
  return null;
}

/** The user's login shell, usually zsh on a Mac. */
export function loginShell() {
  const shell = process.env.SHELL;
  if (typeof shell === 'string' && shell.startsWith('/') && exists(shell)) return shell;
  if (process.platform === 'darwin' && exists('/bin/zsh')) return '/bin/zsh';
  if (exists('/bin/bash')) return '/bin/bash';
  return '/bin/sh';
}

function pythonBin() {
  for (const name of ['python3', 'python']) {
    const found = which(name);
    if (!found) continue;
    try {
      execFileSync(found, ['-c', 'import pty, fcntl, termios'], { timeout: 2000, stdio: 'ignore' });
      return found;
    } catch {}
  }
  return null;
}

function scriptArgs(shell) {
  const script = which('script') || (exists('/usr/bin/script') ? '/usr/bin/script' : null);
  if (!script) return null;
  if (process.platform === 'darwin') return { cmd: script, args: ['-q', '/dev/null', shell, '-l'] };
  return { cmd: script, args: ['-qefc', `${shell} -l`, '/dev/null'] };
}

/**
 * Spawns the login shell. `onData(buffer)` gets PTY bytes, `onExit()` runs when the shell ends.
 * Returns { write, resize, kill }.
 */
export function spawnLoginShell({ columns = 80, rows = 24, cwd = os.homedir(), env = process.env, onData, onExit } = {}) {
  const shell = loginShell();
  const python = pythonBin();
  let child;
  let control = null;
  if (python) {
    child = spawn(python, ['-c', PYTHON_PTY, shell, String(columns), String(rows), cwd], {
      cwd,
      env: { ...env, TERM: 'xterm-256color', COLUMNS: String(columns), LINES: String(rows) },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    control = child.stdio[3];
  } else {
    const script = scriptArgs(shell);
    if (script) {
      child = spawn(script.cmd, script.args, {
        cwd,
        env: { ...env, TERM: 'xterm-256color', COLUMNS: String(columns), LINES: String(rows), SHELL: shell },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      child = spawn(shell, ['-l'], {
        cwd,
        env: { ...env, TERM: 'xterm-256color', COLUMNS: String(columns), LINES: String(rows) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
  }

  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    onExit?.();
  };
  child.stdout?.on('data', (chunk) => onData?.(chunk));
  child.stderr?.on('data', (chunk) => onData?.(chunk));
  child.on('exit', finish);
  child.on('error', finish);
  child.stdin?.on('error', () => {});
  control?.on('error', () => {});

  return {
    pid: child.pid,
    write(data) {
      if (closed || !child.stdin || child.stdin.destroyed) return;
      child.stdin.write(data);
    },
    resize(nextColumns, nextRows) {
      if (closed || !control || control.destroyed) return;
      control.write(`${JSON.stringify({ resize: [nextColumns, nextRows] })}\n`);
    },
    kill() {
      if (closed) return;
      try { child.kill('SIGHUP'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 400).unref();
    },
  };
}
