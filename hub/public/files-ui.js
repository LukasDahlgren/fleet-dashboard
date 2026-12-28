// The file browser: a window over Fleet with one machine's shared folders. Loads its own stylesheet.
// openFileBrowser({ machineId, machineName }) shows it; checkFilesAllowed() tells whether this device may.

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const VIEW_KEY = 'fleet-files-view';

const ICONS = {
  back: '<path d="m15 18-6-6 6-6"/>',
  up: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  upload: '<path d="M12 16V4m-5 5 5-5 5 5M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/>',
  download: '<path d="M12 4v12m-5-5 5 5 5-5M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5.5 15A1.5 1.5 0 0 1 4 13.5v-8A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5"/>',
};
const FOLDER = '<svg class="ff-folder" viewBox="0 0 64 50" aria-hidden="true"><path class="ff-folder-back" d="M4 11a7 7 0 0 1 7-7h12.6a7 7 0 0 1 5 2.1L32 9.6h21a7 7 0 0 1 7 7V39a7 7 0 0 1-7 7H11a7 7 0 0 1-7-7z"/><path class="ff-folder-front" d="M4 22a6 6 0 0 1 6-6h44a6 6 0 0 1 6 6v17a7 7 0 0 1-7 7H11a7 7 0 0 1-7-7z"/></svg>';

const TONES = {
  image: 'png jpg jpeg webp gif avif bmp heic heif svg tiff psd ico',
  media: 'mp4 mov mkv webm avi m4v mp3 m4a wav flac aac ogg',
  doc: 'pdf doc docx pages ppt pptx key xls xlsx numbers rtf epub',
  code: 'js mjs cjs ts tsx jsx py swift go rs java kt c h cpp hpp cs php rb sh zsh bash ps1 bat cmd html css scss vue svelte sql lua r',
  data: 'json jsonl yaml yml toml xml csv tsv plist ini conf lock db sqlite',
  archive: 'zip tar gz tgz 7z rar dmg pkg iso exe msi deb',
};
const TONE_OF = new Map(Object.entries(TONES).flatMap(([tone, exts]) => exts.split(' ').map((ext) => [ext, tone])));

/* ---------- Small helpers ---------- */

/** An element. File names only ever arrive as text, never as markup; `svg` takes the constants above. */
function el(tag, { svg, on = {}, ...props } = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key in node && !key.includes('-')) node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  if (svg) node.innerHTML = svg;
  for (const [type, fn] of Object.entries(on)) node.addEventListener(type, fn);
  node.append(...children.filter(Boolean));
  return node;
}

const icon = (name) => `<svg class="ff-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
const iconButton = (name, label, onClick) => el('button', { type: 'button', class: 'ff-tool', svg: icon(name), 'aria-label': label, title: label, on: { click: onClick } });
const pill = (name, label, onClick, extra = '') => el('button', { type: 'button', class: `ff-pill ${extra}`, svg: icon(name), on: { click: onClick } }, el('span', { text: label }));

function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 999.5 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

function dateText(ms) {
  const date = new Date(ms);
  const thisYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(!thisYear && { year: 'numeric' }) });
}

const join = (...parts) => parts.filter(Boolean).join('/');

function savedView() {
  try { return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; }
}

async function getJson(url, signal) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error('Hub unreachable.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

async function copyText(text, host) {
  if (window.__fleetNativeBridge?.copyText?.(text)) return true;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  // Over plain http there is no clipboard API. The field has to be inside the open window to take focus.
  const focused = document.activeElement;
  const field = el('textarea', { value: text, readOnly: true, class: 'ff-offscreen' });
  host.append(field);
  field.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  field.remove();
  focused?.focus({ preventScroll: true });
  return ok;
}

function loadStyles() {
  if (document.querySelector('link[href*="files-ui.css"]')) return;
  document.head.append(el('link', { rel: 'stylesheet', href: new URL('./files-ui.css', import.meta.url).href }));
}

/* ---------- The window ---------- */

let current = null; // { close } while the window is open

function createBrowser({ machineId, machineName }) {
  const base = `/api/machines/${encodeURIComponent(machineId)}/files`;
  const closed = new AbortController();
  const trail = [];         // places to go back to
  let place = null;         // { root, path } being shown
  let listing = null;       // the Hub's answer for it
  let view = savedView();
  let loading = null;       // AbortController of the request on its way
  let preview = null;       // { controller } while a file is shown
  let uploading = null;     // { xhr } from the first file until the last one is done
  let answerPrompt = null;  // settles the open "Replace?" question
  let toastTimer = 0;
  let dragDepth = 0;

  const fileUrl = (at, extra = {}) => `${base}/content?${new URLSearchParams({ root: at.root, path: at.path, ...extra })}`;

  /* ----- Parts ----- */

  const backBtn = iconButton('back', 'Back', () => goBack());
  const upBtn = iconButton('up', 'Up one folder', () => goUp());
  const crumbs = el('nav', { class: 'ff-crumbs', 'aria-label': 'Folder path' });
  const viewBtn = iconButton('list', 'Show as list', () => setView(view === 'grid' ? 'list' : 'grid'));
  const uploadBtn = pill('upload', 'Upload', () => picker.click(), 'ff-upload');
  const search = el('input', {
    type: 'search', class: 'ff-search-input', placeholder: 'Filter this folder', 'aria-label': 'Filter this folder', autocomplete: 'off',
    on: { input: () => renderEntries() },
  });
  const roots = el('div', { class: 'ff-roots', role: 'group', 'aria-label': 'Folders' });
  const body = el('div', { class: 'ff-body' });
  const previewPane = el('section', { class: 'ff-preview', hidden: true, 'aria-label': 'Preview' });
  const status = el('div', { class: 'ff-status', hidden: true });
  const toastBox = el('div', { class: 'ff-toast', role: 'status' });
  const picker = el('input', {
    type: 'file', multiple: true, hidden: true,
    on: { change: () => { const files = [...picker.files]; picker.value = ''; void upload(files); } },
  });
  // Takes the focus when the window opens, so no button starts out highlighted.
  const panel = el('div', { class: 'ff-panel', tabIndex: -1, autofocus: true },
    el('header', { class: 'ff-head' },
      backBtn, upBtn,
      el('div', { class: 'ff-title' }, el('h2', { id: 'ffTitle', text: machineName || machineId }), crumbs),
      viewBtn, uploadBtn,
      iconButton('close', 'Close', () => close())),
    el('div', { class: 'ff-bar' }, roots, el('label', { class: 'ff-search', svg: icon('search') }, search)),
    body,
    el('div', { class: 'ff-drop', 'aria-hidden': 'true' }, el('span', { text: 'Drop to upload here' })),
    previewPane, status, toastBox, picker);
  const dialog = el('dialog', { class: 'ff', 'aria-labelledby': 'ffTitle' }, panel);

  function toast(text, bad = false) {
    toastBox.textContent = text;
    toastBox.classList.toggle('is-bad', bad);
    toastBox.classList.add('is-shown');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastBox.classList.remove('is-shown'), bad ? 7000 : 3000);
  }

  /** Fills the bar at the bottom, where a message would cover it. */
  function showStatus(...parts) {
    toastBox.classList.remove('is-shown');
    status.replaceChildren(...parts);
    status.hidden = false;
  }

  /* ----- Folders ----- */

  async function show(next, { back = false } = {}) {
    loading?.abort();
    const mine = new AbortController();
    loading = mine;
    const leaving = place;
    const moved = !leaving || leaving.root !== next.root || leaving.path !== next.path;
    panel.classList.add('is-loading');
    body.setAttribute('aria-busy', 'true');
    let data;
    try {
      data = await getJson(`${base}?${new URLSearchParams(next)}`, mine.signal);
    } catch (err) {
      if (mine.signal.aborted) return;
      settle();
      if (listing) toast(err.message, true); // stay where we are
      else renderNotice(err.message, () => void start());
      return;
    }
    if (mine.signal.aborted) return;
    settle();
    if (back) trail.pop();
    else if (moved && leaving) trail.push(leaving);
    place = next;
    listing = data;
    if (moved) { search.value = ''; body.scrollTop = 0; }
    render();
    if (moved && !matchMedia('(hover: none)').matches && !preview) body.querySelector('.ff-item')?.focus({ preventScroll: true });
  }

  function settle() {
    loading = null;
    panel.classList.remove('is-loading');
    body.removeAttribute('aria-busy');
  }

  /** Asks which folders the machine shares, then opens the first. */
  async function start() {
    body.replaceChildren(el('div', { class: 'ff-notice' }, el('span', { class: 'ff-spin' })));
    try {
      const data = await getJson(base, closed.signal);
      if (!data.roots?.length) return renderNotice('No folders are shared on this machine.');
      renderRoots(data.roots, data.roots[0].id);
      await show({ root: data.roots[0].id, path: '' });
    } catch (err) {
      if (!closed.signal.aborted) renderNotice(err.message, () => void start());
    }
  }

  function goBack() {
    if (preview) return closePreview();
    if (trail.length) void show(trail[trail.length - 1], { back: true });
  }
  function goUp() {
    if (listing && listing.parent !== null) void show({ root: place.root, path: listing.parent });
  }

  function openEntry(entry) {
    const at = { root: place.root, path: join(place.path, entry.name) };
    if (entry.kind === 'dir') void show(at);
    else if (entry.previewable) void openPreview(at, entry);
    else download(at, entry.name);
  }

  function download(at, name) {
    const link = el('a', { href: fileUrl(at, { download: '1' }), download: name, hidden: true });
    dialog.append(link);
    link.click();
    link.remove();
    toast(`Downloading ${name}`);
  }

  /* ----- Drawing ----- */

  function render() {
    backBtn.disabled = trail.length === 0;
    upBtn.disabled = !listing || listing.parent === null;
    uploadBtn.disabled = !listing || Boolean(uploading);
    const next = view === 'grid' ? 'list' : 'grid';
    viewBtn.innerHTML = icon(next);
    viewBtn.title = `Show as ${next}`;
    viewBtn.setAttribute('aria-label', viewBtn.title);
    if (!listing) return;
    renderRoots(listing.roots, listing.root);
    renderCrumbs();
    renderEntries();
  }

  function renderRoots(list, active) {
    roots.replaceChildren(...list.map((root) => el('button', {
      type: 'button', class: 'ff-chip', text: root.label, 'aria-pressed': String(root.id === active),
      on: { click: () => void show({ root: root.id, path: '' }) },
    })));
  }

  function renderCrumbs() {
    const parts = listing.path ? listing.path.split('/') : [];
    const steps = [{ label: listing.roots.find((r) => r.id === listing.root)?.label || listing.root, path: '' },
      ...parts.map((label, i) => ({ label, path: parts.slice(0, i + 1).join('/') }))];
    crumbs.replaceChildren(...steps.map((step, i) => el('button', {
      type: 'button', class: 'ff-crumb', text: step.label, 'aria-current': i === steps.length - 1 ? 'location' : null,
      on: { click: () => void show({ root: listing.root, path: step.path }) },
    })));
    crumbs.scrollLeft = crumbs.scrollWidth;
  }

  function renderEntries() {
    if (!listing) return;
    const query = search.value.trim().toLowerCase();
    const shown = query ? listing.entries.filter((entry) => entry.name.toLowerCase().includes(query)) : listing.entries;
    if (!shown.length) return renderNotice(query ? `Nothing here matches “${search.value.trim()}”.` : 'This folder is empty.');
    body.replaceChildren(
      el('ul', { class: `ff-items is-${view}` }, ...shown.map((entry) => el('li', {}, entryButton(entry)))),
      ...(listing.truncated ? [el('p', { class: 'ff-more', text: `Only the first ${listing.entries.length} items are shown.` })] : []));
  }

  function entryButton(entry) {
    const isDir = entry.kind === 'dir';
    const badge = isDir
      ? el('span', { class: 'ff-art', svg: FOLDER })
      : el('span', { class: 'ff-art' }, el('span', { class: `ff-badge is-${TONE_OF.get(entry.ext) || 'plain'}`, text: (entry.ext || 'file').slice(0, 4) }));
    const meta = isDir ? dateText(entry.mtimeMs) : `${sizeText(entry.size)} · ${dateText(entry.mtimeMs)}`;
    return el('button', { type: 'button', class: 'ff-item', title: entry.name, on: { click: () => openEntry(entry) } },
      badge, el('span', { class: 'ff-name', text: entry.name }), el('span', { class: 'ff-meta', text: meta }));
  }

  function renderNotice(text, retry) {
    body.replaceChildren(el('div', { class: 'ff-notice' }, el('p', { text }), retry && el('button', { type: 'button', class: 'ff-pill', text: 'Try again', on: { click: retry } })));
  }

  function setView(next) {
    view = next;
    try { localStorage.setItem(VIEW_KEY, next); } catch {}
    render();
  }

  /* ----- Preview ----- */

  async function openPreview(at, entry) {
    closePreview();
    const mine = { controller: new AbortController(), from: document.activeElement };
    preview = mine;
    const stage = el('div', { class: `ff-stage is-${entry.preview}`, tabIndex: 0 }, el('span', { class: 'ff-spin' }));
    const copyBtn = pill('copy', 'Copy', async () => {
      const ok = await copyText(stage.textContent, dialog);
      toast(ok ? 'Copied.' : 'Copy failed.', !ok);
    });
    copyBtn.hidden = true;
    const closeBtn = iconButton('back', 'Back to folder', closePreview);
    previewPane.replaceChildren(
      el('header', { class: 'ff-head' }, closeBtn,
        el('div', { class: 'ff-title' }, el('h2', { text: entry.name }), el('span', { class: 'ff-meta', text: `${sizeText(entry.size)} · ${dateText(entry.mtimeMs)}` })),
        copyBtn, pill('download', 'Download', () => download(at, entry.name))),
      stage);
    previewPane.hidden = false;
    closeBtn.focus({ preventScroll: true });
    const failed = (text) => { if (preview === mine) stage.replaceChildren(el('p', { class: 'ff-notice', text })); };

    if (entry.preview === 'image') {
      const image = el('img', { alt: entry.name, on: {
        load: () => { if (preview === mine) stage.replaceChildren(image); },
        error: () => failed("This image can't be shown. Try downloading it."),
      } });
      image.src = fileUrl(at);
      return;
    }
    try {
      const res = await fetch(fileUrl(at), { cache: 'no-store', signal: mine.controller.signal });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `HTTP ${res.status}`);
      const text = await res.text();
      if (preview !== mine) return;
      stage.replaceChildren(el('pre', { text }));
      copyBtn.hidden = false;
    } catch (err) {
      failed(err instanceof TypeError ? 'Hub unreachable.' : err.message);
    }
  }

  function closePreview() {
    if (!preview) return;
    const { controller, from } = preview;
    preview = null;
    controller.abort();
    previewPane.hidden = true;
    previewPane.replaceChildren();
    if (from?.isConnected) from.focus({ preventScroll: true });
  }

  /* ----- Upload ----- */

  function sendFile(file, at, overwrite, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      uploading.xhr = xhr;
      xhr.open('POST', `${base}/upload?${new URLSearchParams({ ...at, name: file.name, ...(overwrite && { overwrite: '1' }) })}`);
      xhr.setRequestHeader('X-Fleet-Action', '1');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status === 200 && data?.ok) resolve(data);
        else reject(Object.assign(new Error(data?.error || `HTTP ${xhr.status}`), { status: xhr.status }));
      };
      xhr.onerror = () => reject(new Error('The upload was interrupted.'));
      xhr.onabort = () => reject(Object.assign(new Error('Upload cancelled.'), { cancelled: true }));
      xhr.send(file);
    });
  }

  function showProgress(text) {
    const fill = el('span', { class: 'ff-fill' });
    const bar = el('div', { class: 'ff-track', role: 'progressbar', 'aria-label': text, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, fill);
    showStatus(el('span', { class: 'ff-status-text', text }), bar, el('button', { type: 'button', class: 'ff-pill', text: 'Cancel', on: { click: () => uploading?.xhr?.abort() } }));
    return (share) => {
      const percent = Math.round(share * 100);
      fill.style.transform = `scaleX(${share})`;
      bar.setAttribute('aria-valuenow', String(percent));
    };
  }

  function askReplace(name) {
    return new Promise((resolve) => {
      const answer = (yes) => { answerPrompt = null; resolve(yes); };
      answerPrompt = answer;
      const skip = el('button', { type: 'button', class: 'ff-pill', text: 'Skip', on: { click: () => answer(false) } });
      showStatus(el('span', { class: 'ff-status-text', role: 'alert', text: `${name} already exists.` }), skip,
        el('button', { type: 'button', class: 'ff-pill is-main', text: 'Replace', on: { click: () => answer(true) } }));
      skip.focus({ preventScroll: true });
    });
  }

  async function upload(files) {
    if (!files.length || !place) return;
    if (uploading) return toast('Wait for the current upload to finish.', true);
    const at = place; // the folder may change while this runs
    uploading = { xhr: null };
    render();
    let done = 0;
    let problem = '';
    for (const [i, file] of files.entries()) {
      if (file.size > MAX_UPLOAD_BYTES) { problem = `${file.name} is larger than 50 MB.`; continue; }
      const label = `Uploading ${file.name}${files.length > 1 ? ` (${i + 1} of ${files.length})` : ''}`;
      try {
        try {
          await sendFile(file, at, false, showProgress(label));
        } catch (err) {
          if (err.status !== 409) throw err;
          if (!await askReplace(file.name)) { if (closed.signal.aborted) break; continue; }
          await sendFile(file, at, true, showProgress(label));
        }
        done += 1;
      } catch (err) {
        problem = err.cancelled ? err.message : `${file.name}: ${err.message}`;
        if (err.cancelled) break;
      }
    }
    uploading = null;
    if (closed.signal.aborted) return;
    status.hidden = true;
    status.replaceChildren();
    render();
    if (problem) toast(problem, true);
    else if (done) toast(done === 1 ? 'Uploaded.' : `Uploaded ${done} files.`);
    if (done && !loading && place.root === at.root && place.path === at.path) void show(at);
  }

  function takeDrop(e) {
    const items = [...(e.dataTransfer.items || [])].filter((item) => item.kind === 'file');
    const files = items.length
      ? items.filter((item) => !item.webkitGetAsEntry?.()?.isDirectory).map((item) => item.getAsFile()).filter(Boolean)
      : [...e.dataTransfer.files];
    if (items.length > files.length) toast("Folders can't be uploaded, only files.", true);
    return files;
  }

  /* ----- Window ----- */

  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  function dragging(on) {
    if (!on) dragDepth = 0;
    panel.classList.toggle('is-dropping', on && Boolean(listing) && !preview);
  }
  dialog.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); dragDepth += 1; dragging(true); } });
  dialog.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  dialog.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) dragging(false); });
  dialog.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragging(false);
    if (!preview) void upload(takeDrop(e));
  });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !e.target.matches('input') && !preview) { e.preventDefault(); goUp(); }
  });
  dialog.addEventListener('cancel', (e) => {
    if (e.target !== dialog) return; // the file picker sends one too
    e.preventDefault();
    if (preview) closePreview();
    else close();
  });
  dialog.addEventListener('close', () => close());
  // Fleet listens on the whole page for shortcuts, pasted files and drops. None of that is meant for it here.
  for (const type of ['keydown', 'paste', 'dragover', 'dragleave', 'drop', 'click', 'input', 'change', 'submit']) {
    dialog.addEventListener(type, (e) => e.stopPropagation());
  }
  // When a focused button goes away, keys land on the page itself instead of in here.
  for (const type of ['keydown', 'paste']) {
    window.addEventListener(type, (e) => { if (!dialog.contains(e.target)) e.stopPropagation(); }, { capture: true, signal: closed.signal });
  }

  function close() {
    if (closed.signal.aborted) return;
    closed.abort();
    current = null;
    loading?.abort();
    closePreview();
    answerPrompt?.(false);
    uploading?.xhr?.abort();
    clearTimeout(toastTimer);
    if (dialog.open) dialog.close();
    dialog.remove();
  }

  document.body.append(dialog);
  render();
  dialog.showModal();
  void start();
  return { close };
}

/* ---------- For the rest of Fleet ---------- */

export function openFileBrowser({ machineId, machineName } = {}) {
  if (!machineId) return;
  closeFileBrowser();
  loadStyles();
  current = createBrowser({ machineId, machineName });
}

export function closeFileBrowser() {
  current?.close();
}

/** Whether this device may browse files. False when the Hub can't be reached. */
export async function checkFilesAllowed() {
  try {
    return (await getJson('/api/files/status', AbortSignal.timeout(10_000))).allowed === true;
  } catch {
    return false;
  }
}

loadStyles();
window.FleetFiles = { openFileBrowser, closeFileBrowser, checkFilesAllowed };
