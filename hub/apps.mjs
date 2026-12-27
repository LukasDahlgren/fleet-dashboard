// App shortcuts: apps you picked per machine, to open or close from its page.
// Clients only ever send an id from the machine's own list of installed apps, never a path or command to run.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { processKey } from './processes.mjs';

export const MAX_APPS = 24;
const QUIT_TIMEOUT_MS = 8000;
const APP_DIRS = [
  '/Applications',
  '/System/Applications',
  path.join(os.homedir(), 'Applications'),
];

function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** "/Applications/Safari.app/Contents/MacOS/Safari" -> "Safari.app". Null for anything that isn't an app's main program. */
export function bundleOf(execPath) {
  return String(execPath).match(/\/([^/]+\.app)\/Contents\/MacOS\//)?.[1] || null;
}

/** Installed Mac apps as [{ id, name, process }], including those one folder down (Utilities, suites). */
export async function listMacApps(dirs = APP_DIRS) {
  const found = new Map();
  const scan = async (dir, depth) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.name.endsWith('.app')) {
        const key = entry.name.toLowerCase();
        if (!found.has(key)) found.set(key, { id: full, name: entry.name.slice(0, -4), process: entry.name });
      } else if (depth > 0 && entry.isDirectory()) {
        await scan(full, depth - 1);
      }
    }
  };
  for (const dir of dirs) await scan(dir, 1);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Drawn by macOS itself, so it works for every kind of app icon. Printed as base64, since osascript only writes text.
const ICON_SCRIPT = `
ObjC.import('AppKit');
function run([bundle]) {
  const size = 128;
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  const context = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  $.NSGraphicsContext.setCurrentContext(context);
  $.NSWorkspace.sharedWorkspace.iconForFile(bundle).drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, size, size), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
  context.flushGraphics;
  return ObjC.unwrap(rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).base64EncodedStringWithOptions(0));
}`;
const ICON_TTL_MS = 86_400_000;
const iconCache = new Map(); // bundle path -> { at, png: Promise<Buffer|null> }

/** The icon of the app with this name on this Mac, as a PNG. Null when it isn't installed here. */
export async function macAppIcon(name, apps) {
  const app = apps.find((a) => a.name.toLowerCase() === String(name).toLowerCase());
  if (!app) return null;
  const cached = iconCache.get(app.id);
  if (cached && Date.now() - cached.at < ICON_TTL_MS) return cached.png;
  const png = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', ICON_SCRIPT, app.id]).then((res) => {
    const body = Buffer.from(res.ok ? res.stdout.trim() : '', 'base64');
    if (body.length) return body;
    iconCache.delete(app.id);
    return null;
  });
  iconCache.set(app.id, { at: Date.now(), png });
  return png;
}

export async function openMacApp(app) {
  const res = await run('/usr/bin/open', [app.id]);
  if (!res.ok) throw new Error(`Couldn't open ${app.name}.`);
  return { message: `Opened ${app.name}.` };
}

// NSRunningApplication.terminate is a normal Quit: the app can still ask about unsaved work.
const QUIT_SCRIPT = `
ObjC.import('AppKit');
function run([bundle, mode]) {
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  let count = 0;
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    if (app.bundleURL.isNil() || ObjC.unwrap(app.bundleURL.lastPathComponent) !== bundle) continue;
    count++;
    if (mode === 'quit') app.terminate;
  }
  return count;
}`;

export async function closeMacApp(app) {
  const ask = async (mode) => {
    const res = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', QUIT_SCRIPT, app.process, mode]);
    if (!res.ok) throw new Error(`Couldn't close ${app.name}.`);
    return Number(res.stdout.trim());
  };
  if (await ask('quit') === 0) return { message: `${app.name} isn't running.` };
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    if (await ask('count') === 0) return { message: `Closed ${app.name}.` };
  }
  return { message: `${app.name} is still open. It may be asking you something.` };
}

// Apps whose real work is done by a background service: they count as running without their tray app.
const BACKGROUND_PROCESS = new Map([['tailscale-ipn', 'tailscaled']]);

/** Saved shortcuts with live state. running is null while unknown (offline, or an agent without process lists). */
export function resolveApps(saved, { online, processes, runningApps } = {}) {
  const names = runningApps || processes?.map((p) => p.name);
  const running = online && names ? new Set(names.map(processKey)) : null;
  const isRunning = (process) => {
    const key = processKey(process);
    return running.has(key) || running.has(BACKGROUND_PROCESS.get(key));
  };
  return (saved || []).map(({ id, name, process }) => ({
    id,
    name,
    running: running ? isRunning(process) : null,
  }));
}
