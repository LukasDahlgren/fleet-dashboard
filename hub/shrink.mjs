import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { saveUpload } from './drop.mjs';

/**
 * Makes photos and videos smaller. An upload is converted in a private work folder and only the
 * result becomes a Drop item. Clients pick a preset by name; they never supply tool arguments.
 */
export const VIDEO_PRESETS = {
  smaller: { shortSide: 1080, codec: 'hevc', bitrate: 6_000_000 },
  smallest: { shortSide: 720, codec: 'hevc', bitrate: 2_500_000 },
  compatible: { shortSide: 1080, codec: 'h264', bitrate: 9_000_000 },
  fit: { codec: 'h264' },
};
export const PHOTO_PRESETS = {
  share: { longSide: 2048, format: 'jpeg', quality: 80 },
  web: { longSide: 1600, format: 'webp', quality: 80 },
  small: { longSide: 1280, format: 'jpeg', quality: 75 },
  same: { longSide: null, format: 'same', quality: 55 },
};
export const FIT_SIZES_MB = [10, 25, 50, 100];

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.3gp']);
const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.heic', '.heif', '.png', '.webp', '.tif', '.tiff']);
const MIME_EXTS = {
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-matroska': '.mkv',
  'image/jpeg': '.jpg', 'image/heic': '.heic', 'image/heif': '.heif', 'image/png': '.png', 'image/webp': '.webp', 'image/tiff': '.tiff',
};
const OUTPUT_MIME = { '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.heic': 'image/heic' };
// Real media containers only: playlist formats can make ffmpeg open other local files.
const INPUT_GUARD = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi'];
// Web images are converted to sRGB, since the profile can get lost on the way through PNG.
const SRGB = '/System/Library/ColorSync/Profiles/sRGB Profile.icc';
const VIDEO_TIMEOUT_MS = 3 * 60 * 60_000;
const PHOTO_TIMEOUT_MS = 2 * 60_000;
const NOTICE_TTL_MS = 60 * 60_000; // how long "failed" and "already small" stay listed
const BATCH_IDLE_MS = 5000;
const MAX_PENDING_PER_DEVICE = 200;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** { kind: 'video' | 'photo', ext } for files that can be shrunk, otherwise null. */
export function classifyMedia(fileName, mimeType) {
  const nameExt = path.extname(String(fileName || '')).toLowerCase();
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const ext = VIDEO_EXTS.has(nameExt) || PHOTO_EXTS.has(nameExt) ? nameExt : nameExt ? null : MIME_EXTS[mime];
  if (!ext) return null;
  return { kind: VIDEO_EXTS.has(ext) ? 'video' : 'photo', ext };
}

export function validateShrinkOptions(kind, { preset, fitMb } = {}) {
  const presets = kind === 'video' ? VIDEO_PRESETS : PHOTO_PRESETS;
  if (!Object.hasOwn(presets, String(preset))) throw fail('Unknown shrink preset.');
  if (preset !== 'fit') return { preset, fitMb: null };
  const mb = Number(fitMb);
  if (!FIT_SIZES_MB.includes(mb)) throw fail(`Size must be one of ${FIT_SIZES_MB.join(', ')} MB.`);
  return { preset, fitMb: mb };
}

/** Picks out what matters from `ffprobe -show_streams -show_format` JSON. */
export function parseProbe(raw) {
  const streams = Array.isArray(raw?.streams) ? raw.streams : [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const duration = Number(raw?.format?.duration) || Number(video?.duration) || 0;
  if (!video?.width || !video?.height || !(duration > 0)) throw fail('This video could not be read.');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const rotation = Number((video.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation) || 0;
  const sideways = Math.abs(rotation) % 180 === 90;
  const [num, den] = String(video.avg_frame_rate || '').split('/').map(Number);
  const fps = num > 0 && den > 0 ? num / den : 30;
  const totalRate = Number(raw.format?.bit_rate) || (Number(raw.format?.size) * 8) / duration || 0;
  return {
    duration,
    width: sideways ? video.height : video.width,
    height: sideways ? video.width : video.height,
    fps,
    videoIndex: video.index,
    audioIndex: audio ? audio.index : null,
    videoBitrate: Number(video.bit_rate) || Math.max(0, totalRate - (audio ? 128_000 : 0)),
    codec: video.codec_name,
    tenBit: /10/.test(video.pix_fmt || ''),
    hdr: ['arib-std-b67', 'smpte2084'].includes(video.color_transfer),
    createdAt: String(raw.format?.tags?.creation_time || '').match(/^\d{4}-\d\d-\d\dT[\d:.]+Z?/)?.[0] || null,
  };
}

/** Size, bitrate and frame rate for a video. `skip` means converting would cost quality for little gain. */
export function planVideo(info, { preset, fitMb }, sourceBytes) {
  const short = Math.min(info.width, info.height);
  const sized = (limit) => {
    const k = Math.min(1, limit / short);
    return { width: even(info.width * k), height: even(info.height * k) };
  };
  if (preset === 'fit') {
    const limit = fitMb * 1_000_000;
    if (sourceBytes <= limit) return { skip: true };
    const fps = Math.min(info.fps, 30);
    const totalRate = (limit * 0.96 * 8) / info.duration;
    const audioRate = info.audioIndex === null ? 0 : totalRate > 600_000 ? 128_000 : 64_000;
    const bitrate = Math.floor(Math.min(totalRate - audioRate, 12_000_000));
    // The largest picture that still gets enough bits per pixel to look decent.
    const steps = [1080, 720, 540, 360].filter((s, i, all) => s <= short || i === all.length - 1);
    const pick = steps.find((s) => { const d = sized(s); return bitrate / (d.width * d.height * fps) >= 0.05; }) || steps.at(-1);
    const dims = sized(pick);
    if (bitrate < 60_000 || bitrate / (dims.width * dims.height * fps) < 0.012) {
      throw fail(`This video is too long to fit under ${fitMb} MB.`);
    }
    return { ...dims, fps: info.fps > 31 ? 30 : null, bitrate, audioRate, codec: 'h264', twoPass: true, limit };
  }
  const p = VIDEO_PRESETS[preset];
  const dims = sized(p.shortSide);
  const pixels = (dims.width * dims.height) / (p.shortSide * p.shortSide * (16 / 9));
  const ideal = p.bitrate * Math.min(1, pixels) * Math.min(2.5, Math.max(1, (info.fps / 30) ** 0.6));
  // Changing format is the point of "compatible", so only then is a bigger file fine.
  const formatChange = preset === 'compatible' && (info.codec !== 'h264' || info.tenBit);
  const ceiling = info.videoBitrate > 0 ? info.videoBitrate * (formatChange ? 1.6 : 0.7) : ideal;
  const bitrate = Math.floor(Math.min(ideal, ceiling));
  if (!formatChange && bitrate < ideal * 0.4) return { skip: true };
  return { ...dims, fps: null, bitrate, audioRate: 128_000, codec: p.codec, twoPass: false, formatChange };
}

export function videoArgs({ input, output, info, plan, keepLocation, pass = null, passLog = null }) {
  const toSdr = info.hdr && plan.codec === 'h264';
  const filters = [`scale=${plan.width}:${plan.height}:flags=lanczos`];
  if (plan.fps) filters.push(`fps=${plan.fps}`);
  if (toSdr) {
    // The system converter maps HDR to normal range; dropping the tags instead would wash colours out.
    filters.push('format=p010le', 'hwupload', 'scale_vt=color_matrix=bt709:color_primaries=bt709:color_transfer=bt709', 'hwdownload', 'format=p010le');
  }
  const keepHdr = info.hdr && !toSdr;
  filters.push(keepHdr ? 'format=p010le' : 'format=yuv420p');
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-progress', 'pipe:1', '-nostats'];
  if (toSdr) args.push('-init_hw_device', 'videotoolbox=vt', '-filter_hw_device', 'vt');
  args.push('-hwaccel', 'videotoolbox', ...INPUT_GUARD, '-i', input, '-map', `0:${info.videoIndex}`);
  if (info.audioIndex !== null && pass !== 1) args.push('-map', `0:${info.audioIndex}`);
  args.push('-vf', filters.join(','));
  if (plan.codec === 'hevc') {
    args.push('-c:v', 'hevc_videotoolbox', '-tag:v', 'hvc1', '-profile:v', keepHdr ? 'main10' : 'main');
  } else if (plan.twoPass) {
    args.push('-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'high', '-pass', String(pass), '-passlogfile', passLog);
  } else {
    args.push('-c:v', 'h264_videotoolbox', '-profile:v', 'high');
  }
  args.push('-b:v', String(plan.bitrate));
  if (pass === 1) return [...args, '-an', '-f', 'null', '/dev/null'];
  if (info.audioIndex !== null) args.push('-c:a', 'aac', '-b:a', String(plan.audioRate), '-ac', '2');
  if (keepLocation) args.push('-map_metadata', '0', '-movflags', '+faststart+use_metadata_tags');
  else {
    args.push('-map_metadata', '-1', '-movflags', '+faststart');
    if (info.createdAt) args.push('-metadata', `creation_time=${info.createdAt}`);
  }
  return [...args, output];
}

/**
 * Removes GPS data from a JPEG or HEIC in place, without changing its length, so rotation, date and
 * colour profile survive. (sips copies GPS along when it converts.) Returns how many blocks it cleared.
 */
export function scrubLocation(buf) {
  let cleared = 0;
  for (const [magic, little] of [['II*\0', true], ['MM\0*', false]]) {
    const u16 = (at) => (little ? buf.readUInt16LE(at) : buf.readUInt16BE(at));
    const u32 = (at) => (little ? buf.readUInt32LE(at) : buf.readUInt32BE(at));
    for (let at = buf.indexOf(magic, 0, 'latin1'); at >= 0; at = buf.indexOf(magic, at + 1, 'latin1')) {
      if (at + 8 > buf.length) break;
      const ifd = at + u32(at + 4);
      if (ifd + 2 > buf.length) continue;
      const count = u16(ifd);
      if (count > 512 || ifd + 2 + count * 12 > buf.length) continue;
      for (let i = 0; i < count; i += 1) {
        const entry = ifd + 2 + i * 12;
        if (u16(entry) !== 0x8825 || u16(entry + 2) !== 4) continue;
        const gps = at + u32(entry + 8);
        if (gps + 2 > buf.length) continue;
        const n = u16(gps);
        if (n > 64 || gps + 2 + n * 12 > buf.length) continue;
        for (let j = 0; j < n; j += 1) {
          const e = gps + 2 + j * 12;
          const bytes = ([0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8][u16(e + 2)] || 1) * u32(e + 4);
          const start = at + u32(e + 8);
          if (bytes > 4 && bytes < 4096 && start + bytes <= buf.length) buf.fill(0, start, start + bytes);
        }
        buf.fill(0, gps, gps + 2 + n * 12);
        cleared += 1;
      }
    }
  }
  const open = '<x:xmpmeta';
  const close = '</x:xmpmeta>';
  for (let at = buf.indexOf(open); at >= 0; at = buf.indexOf(open, at + 1)) {
    const end = buf.indexOf(close, at);
    if (end < 0) break;
    if (/GPS|Location|City|Country/i.test(buf.toString('latin1', at, end))) {
      buf.fill(0x20, at, end + close.length);
      cleared += 1;
    }
  }
  return cleared;
}

function findTool(name) {
  const dirs = [...String(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const full = path.join(dir, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // try the next folder
    }
  }
  return null;
}

export function detectShrinkTools(find = findTool) {
  const mac = process.platform === 'darwin';
  const tools = {
    ffmpeg: mac ? find('ffmpeg') : null,
    ffprobe: mac ? find('ffprobe') : null,
    sips: mac ? find('sips') : null,
    cwebp: mac ? find('cwebp') : null,
  };
  const video = Boolean(tools.ffmpeg && tools.ffprobe);
  return { tools, available: { video, photo: Boolean(tools.sips), web: Boolean(tools.sips && tools.cwebp && video) } };
}

const megabytes = (n) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1).replace(/\.0$/, '')} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Push text for a finished batch. Leaves file names out, like the other Drop pushes. */
export function batchMessage(jobs) {
  const done = jobs.filter((j) => j.status === 'done');
  const failed = jobs.filter((j) => j.status === 'failed').length;
  const skipped = jobs.filter((j) => j.status === 'skipped').length;
  const parts = [];
  if (done.length) {
    const videos = done.filter((j) => j.kind === 'video').length;
    const noun = videos === done.length ? 'video' : videos ? 'file' : 'photo';
    const sum = (key) => done.reduce((total, j) => total + j[key], 0);
    parts.push(`${done.length} ${noun}${done.length === 1 ? '' : 's'} ready, ${megabytes(sum('before'))} → ${megabytes(sum('after'))}`);
  }
  if (skipped) parts.push(`${skipped} already small`);
  if (failed) parts.push(`${failed} failed`);
  return parts.join(' · ');
}

export function createShrinker({
  dataDir,
  dropStore,
  deviceName = (id) => id,
  notify = () => {},
  maxFileBytes,
  maxTotalBytes,
  detected = detectShrinkTools(),
}) {
  const { tools, available } = detected;
  const workRoot = path.join(dataDir, 'shrink');
  fs.rmSync(workRoot, { recursive: true, force: true }); // left over from a Hub that stopped mid-job
  fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });

  let jobs = [];
  let closed = false;
  const lanes = { video: false, photo: false }; // one of each at a time, so photos never wait for a long video
  const batches = new Map();
  let lastEmit = 0;

  const pendingBytes = () => jobs.reduce((sum, j) => sum + (j.pending ? j.before : 0), 0);

  function changed(force = true) {
    const now = Date.now();
    if (!force && now - lastEmit < 700) return;
    lastEmit = now;
    dropStore.emitChange('shrink');
  }

  function view(deviceId) {
    const now = Date.now();
    jobs = jobs.filter((j) => j.pending || now - j.finishedAt < NOTICE_TTL_MS);
    return {
      available,
      jobs: jobs
        .filter((j) => deviceId && j.owner === deviceId && j.status !== 'done')
        .map((j) => ({ id: j.id, name: j.name, kind: j.kind, status: j.status, pct: Math.floor(j.pct), before: j.before, error: j.error })),
    };
  }

  function exec(job, cmd, args, { timeout, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      if (job.cancelled) { reject(fail('Cancelled.')); return; }
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      job.child = child;
      let out = '';
      let err = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        if (onProgress) {
          const us = [...chunk.matchAll(/out_time_us=(\d+)/g)].at(-1)?.[1];
          if (us) onProgress(Number(us) / 1e6);
        } else if (out.length < 4_000_000) out += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { err = (err + chunk).slice(-2000); });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        job.child = null;
        if (job.cancelled) reject(fail('Cancelled.'));
        else if (code === 0) resolve(out);
        else reject(Object.assign(new Error(`${path.basename(cmd)} exited with ${code}`), { detail: err.trim() }));
      });
      if (onProgress) {
        try { process.kill(child.pid, 0); execFile('/usr/bin/caffeinate', ['-i', '-w', String(child.pid)], () => {}); } catch { /* already done */ }
      }
    });
  }

  async function shrinkVideo(job, dir, input) {
    const probe = await exec(job, tools.ffprobe, ['-v', 'error', ...INPUT_GUARD, '-show_streams', '-show_format', '-of', 'json', input], { timeout: 60_000 });
    const info = parseProbe(JSON.parse(probe));
    const plan = planVideo(info, job, job.before);
    if (plan.skip) return null;
    const output = path.join(dir, 'out.mp4');
    const passLog = path.join(dir, 'pass');
    const encode = (pass, from, to) => exec(
      job,
      tools.ffmpeg,
      videoArgs({ input, output, info, plan, keepLocation: job.keepLocation, pass, passLog }),
      {
        timeout: VIDEO_TIMEOUT_MS,
        onProgress: (sec) => { job.pct = from + (to - from) * Math.min(1, sec / info.duration); changed(false); },
      },
    );
    if (!plan.twoPass) await encode(null, 0, 99);
    else {
      await encode(1, 0, 40);
      await encode(2, 40, 99);
      const size = fs.statSync(output).size;
      if (size > plan.limit) {
        plan.bitrate = Math.floor(plan.bitrate * (plan.limit / size) * 0.94);
        await encode(2, 40, 99);
        if (fs.statSync(output).size > plan.limit) throw fail(`Could not get this video under ${job.fitMb} MB.`);
      }
    }
    return { output, ext: '.mp4', formatChange: plan.formatChange };
  }

async function isAnimatedWebp(filePath) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, 4096, 0);
    return buf.subarray(0, bytesRead).includes('ANIM');
  } finally {
    await fh.close();
  }
}

  async function shrinkPhoto(job, dir, input) {
    const preset = PHOTO_PRESETS[job.preset];
    const props = await exec(job, tools.sips, ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'format', '-g', 'hasAlpha', input], { timeout: PHOTO_TIMEOUT_MS });
    const prop = (key) => props.match(new RegExp(`${key}: (\\S+)`))?.[1];
    const longest = Math.max(Number(prop('pixelWidth')) || 0, Number(prop('pixelHeight')) || 0);
    if (!longest) throw fail('This photo could not be read.');
    const source = String(prop('format')).toLowerCase();
    if (source === 'webp' && await isAnimatedWebp(input)) throw fail('Animated images are not supported.');
    const alpha = prop('hasAlpha') === 'yes';
    let format = preset.format;
    if (format === 'same') format = /^hei[cf]$/.test(source) ? 'heic' : ['png', 'webp'].includes(source) && available.web ? 'webp' : 'jpeg';
    const resize = preset.longSide && longest > preset.longSide ? ['-Z', String(preset.longSide)] : [];

    if (format === 'webp') {
      // cwebp ignores rotation, so ffmpeg turns the pixels the right way up first.
      const step = path.join(dir, alpha ? 'step.png' : 'step.jpg');
      const upright = path.join(dir, 'upright.png');
      const output = path.join(dir, 'out.webp');
      await exec(job, tools.sips, ['-s', 'format', alpha ? 'png' : 'jpeg', ...(alpha ? [] : ['-s', 'formatOptions', '95']), '-m', SRGB, ...resize, input, '--out', step], { timeout: PHOTO_TIMEOUT_MS });
      job.pct = 40;
      await exec(job, tools.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', step, '-frames:v', '1', upright], { timeout: PHOTO_TIMEOUT_MS });
      await exec(job, tools.cwebp, ['-quiet', '-q', String(preset.quality), '-metadata', 'icc', upright, '-o', output], { timeout: PHOTO_TIMEOUT_MS });
      return { output, ext: '.webp', formatChange: false };
    }
    const ext = format === 'heic' ? '.heic' : '.jpg';
    const output = path.join(dir, `out${ext}`);
    await exec(job, tools.sips, ['-s', 'format', format, '-s', 'formatOptions', String(preset.quality), ...resize, input, '--out', output], { timeout: PHOTO_TIMEOUT_MS });
    // sips can report success without writing anything.
    try {
      await fs.promises.access(output);
    } catch {
      throw fail('This photo could not be converted.');
    }
    if (!job.keepLocation) {
      const buf = await fs.promises.readFile(output);
      if (scrubLocation(buf)) await fs.promises.writeFile(output, buf);
    }
    return { output, ext, formatChange: format === 'jpeg' && !['jpeg', 'png'].includes(source) };
  }

  async function runJob(job) {
    job.status = 'running';
    changed();
    const input = path.join(job.dir, `source${job.ext}`);
    try {
      const result = await (job.kind === 'video' ? shrinkVideo : shrinkPhoto)(job, job.dir, input);
      const size = result ? fs.statSync(result.output).size : 0;
      const worthIt = result && size > 0 && (result.formatChange || size < job.before * 0.95);
      if (!worthIt && job.target === job.owner) {
        job.status = 'skipped';
        return;
      }
      // Someone else still needs the file. The original may hold a location, so it only goes out if that is allowed.
      const useOriginal = !worthIt && (job.keepLocation || !result);
      if (useOriginal && !job.keepLocation) throw fail('Already small. Send it as it is instead.');
      if (job.cancelled) return;
      const file = useOriginal ? input : result.output;
      const base = job.name.replace(/\.[^.]*$/, '') || job.kind;
      const self = job.target === job.owner;
      const item = await dropStore.addFileStream(fs.createReadStream(file), {
        fileName: useOriginal ? job.name : `${base}-small${result.ext}`,
        mimeType: useOriginal ? undefined : OUTPUT_MIME[result.ext],
        target: job.target,
        from: self ? 'Shrink' : deviceName(job.owner),
        // No sender when it comes back to you, so it lands in your own inbox.
        fromDeviceId: self ? null : job.owner,
        originalSize: useOriginal ? null : job.before,
      });
      job.item = item;
      job.after = item.size;
      job.status = 'done';
    } catch (err) {
      if (job.cancelled) return;
      job.status = 'failed';
      job.error = err.status ? err.message : `This ${job.kind} could not be converted.`;
      if (!err.status) console.error(`[shrink] ${job.id} failed: ${err.message}${err.detail ? `: ${err.detail}` : ''}`);
    } finally {
      job.pending = false;
      job.finishedAt = Date.now();
      fs.rmSync(job.dir, { recursive: true, force: true });
    }
  }

  async function pump(kind) {
    if (lanes[kind] || closed) return;
    const job = jobs.find((j) => j.kind === kind && j.status === 'queued');
    if (!job) return;
    lanes[kind] = true;
    await runJob(job);
    lanes[kind] = false;
    changed();
    settleBatch(job.batch);
    void pump(kind);
  }

  /** One push per batch: when every announced file is in and finished, or nothing has happened for a while. */
  function settleBatch(key) {
    const batch = batches.get(key);
    if (!batch) return;
    clearTimeout(batch.timer);
    if (batch.uploading > 0 || batch.jobs.some((j) => j.pending)) return;
    const finish = () => {
      batches.delete(key);
      const settled = batch.jobs.filter((j) => !j.cancelled);
      if (!settled.length) return;
      const done = settled.filter((j) => j.status === 'done');
      const owner = settled[0].owner;
      const groups = new Map();
      for (const job of done) groups.set(job.target, [...(groups.get(job.target) || []), job]);
      for (const [target, list] of groups) {
        const self = target === owner;
        notify(list[0].item, { title: self ? 'Shrink finished' : `Drop from ${deviceName(owner)}`, body: batchMessage(self ? settled : list) });
      }
      if (!groups.has(owner) && done.length < settled.length) {
        notify({ id: settled[0].id, kind: 'file', target: owner }, { title: 'Shrink finished', body: batchMessage(settled) });
      }
    };
    if (batch.received >= batch.size) finish();
    else { batch.timer = setTimeout(finish, BATCH_IDLE_MS); batch.timer.unref?.(); }
  }

  async function add(stream, { fileName, mimeType, preset, fitMb, target, owner, keepLocation = false, batch, batchSize }) {
    const reject = (err) => { stream.resume(); throw err; };
    const media = classifyMedia(fileName, mimeType);
    if (!media) return reject(fail('Only photos and videos can be shrunk.', 415));
    if (!available[media.kind]) return reject(fail(`The Hub has no tool for shrinking ${media.kind}s.`, 501));
    let options;
    try {
      options = validateShrinkOptions(media.kind, { preset, fitMb });
    } catch (err) {
      return reject(err);
    }
    if (options.preset === 'web' && !available.web) return reject(fail('The Hub has no WebP tool.', 501));
    const goal = !target || target === 'me' ? owner : target;
    if (!dropStore.getTargets().some((t) => t.id === goal)) return reject(fail('Unknown device.'));
    if (jobs.filter((j) => j.owner === owner && j.pending).length >= MAX_PENDING_PER_DEVICE) {
      return reject(fail('Too many files are waiting. Try again when some are done.', 429));
    }

    const id = `shr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const dir = path.join(workRoot, id);
    const key = `${owner}:${/^[a-z0-9]{4,40}$/i.test(batch || '') ? batch : id}`;
    const group = batches.get(key) || { uploading: 0, received: 0, size: Math.min(500, Math.max(1, Number(batchSize) || 1)), jobs: [], timer: null };
    clearTimeout(group.timer);
    batches.set(key, group);
    group.uploading += 1;
    let job;
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      const used = dropStore.list().stats.totalBytes + pendingBytes();
      const bytes = await saveUpload(stream, path.join(dir, `source${media.ext}`), { maxFileBytes, availableQuota: maxTotalBytes - used });
      if (closed) throw fail('The Hub is restarting.', 503);
      job = {
        id, dir, owner, target: goal, name: fileName, kind: media.kind, ext: media.ext, ...options, keepLocation,
        batch: key, before: bytes, after: null, status: 'queued', pct: 0, error: null, pending: true, cancelled: false, child: null, finishedAt: 0,
      };
      jobs.push(job);
      group.jobs.push(job);
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    } finally {
      group.uploading -= 1;
      group.received += 1;
      if (!job) settleBatch(key);
    }
    changed();
    void pump(media.kind);
    return { id, name: job.name, kind: job.kind, status: 'queued' };
  }

  /** Cancels a waiting or running job, or dismisses a finished notice. */
  function remove(id, deviceId) {
    const job = jobs.find((j) => j.id === id && j.owner === deviceId);
    if (!job) return false;
    const running = job.status === 'running';
    job.cancelled = job.pending;
    jobs = jobs.filter((j) => j !== job);
    if (running) job.child?.kill('SIGKILL');
    else if (job.pending) {
      job.pending = false;
      fs.rmSync(job.dir, { recursive: true, force: true });
      settleBatch(job.batch);
    }
    changed();
    return true;
  }

  function close() {
    closed = true;
    for (const batch of batches.values()) clearTimeout(batch.timer);
    for (const job of jobs) {
      job.cancelled = true;
      job.child?.kill('SIGKILL');
    }
    fs.rmSync(workRoot, { recursive: true, force: true });
  }

  return { add, remove, view, close };
}
