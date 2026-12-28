// The file browser: a window over Fleet with one machine's shared folders. Loads its own stylesheet.
// openFileBrowser({ machineId, machineName }) shows it; checkFilesAllowed() tells whether this device may.
// What a file looks like once it is opened is in files-preview.js.
import { FOLDER, TONE_OF, dateText, el, icon, iconButton, pill, sizeText } from './files-parts.js';
import { showPreview } from './files-preview.js';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const VIEW_KEY = 'fleet-files-view';
const SORT_KEY = 'fleet-files-sort';
const FULL_KEY = 'fleet-files-full';
const MAX_THUMB_BYTES = 2 * 1024 * 1024;
const THUMBS_AT_ONCE = 3; // the browser has six connections to the Hub, and the rest of Fleet needs some
const SORTS = { name: 'Name', newest: 'Newest', largest: 'Largest', type: 'Type' };

const join = (...parts) => parts.filter(Boolean).join('/');

function saved(key, allowed) {
  let value = null;
  try { value = localStorage.getItem(key); } catch {}
  return allowed.includes(value) ? value : allowed[0];
}
function save(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

/** Folders first. The Hub's own order is by name, and sorting keeps it where two are equal. */
function sortEntries(entries, by) {
  const compare = {
    newest: (a, b) => b.mtimeMs - a.mtimeMs,
    largest: (a, b) => (b.size ?? 0) - (a.size ?? 0),
    type: (a, b) => a.ext.localeCompare(b.ext),
  }[by];
  return compare ? [...entries].sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || compare(a, b)) : entries;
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
  let view = saved(VIEW_KEY, ['grid', 'list']);
  let sort = saved(SORT_KEY, Object.keys(SORTS));
  let full = saved(FULL_KEY, ['0', '1']) === '1';
  let shown = [];           // the entries on screen, in order
  let rows = new Map();     // entry -> its element, kept while the folder is open so pictures load once
  let loading = null;       // AbortController of the request on its way
  let preview = null;       // { controller, at, entry } while a file is shown
  const visited = [];       // files that links were followed from, to go back to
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
  const sorter = el('select', { class: 'ff-sort', 'aria-label': 'Sort by', on: { change: () => { sort = sorter.value; save(SORT_KEY, sort); renderEntries(); } } },
    ...Object.entries(SORTS).map(([value, text]) => el('option', { value, text })));
  sorter.value = sort;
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
    el('div', { class: 'ff-bar' }, roots, el('div', { class: 'ff-find' }, el('label', { class: 'ff-search', svg: icon('search') }, search), sorter)),
    body,
    el('div', { class: 'ff-drop', 'aria-hidden': 'true' }, el('span', { text: 'Drop to upload here' })),
    previewPane, status, toastBox, picker);
  const dialog = el('dialog', { class: `ff${full ? ' is-full' : ''}`, 'aria-labelledby': 'ffTitle' }, panel);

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

  /* ----- Thumbnails ----- */

  /** Loads pictures as they scroll into view, a few at a time. Until then, and if one fails, its badge is shown. */
  const thumbs = (() => {
    const urls = new Map();    // element -> address, until it has been seen
    const waiting = new Set();
    const busy = new Set();
    const seen = new IntersectionObserver((changes) => {
      for (const { target, isIntersecting } of changes) {
        if (isIntersecting) waiting.add(target);
        else waiting.delete(target);
      }
      next();
    }, { root: body, rootMargin: '120px' });
    function next() {
      for (const art of waiting) {
        if (busy.size >= THUMBS_AT_ONCE) return;
        waiting.delete(art);
        seen.unobserve(art);
        const image = el('img', { class: 'ff-thumb', alt: '', decoding: 'async' });
        const done = () => { if (busy.delete(image)) next(); };
        image.onload = () => { art.replaceChildren(image); done(); };
        image.onerror = done;
        busy.add(image);
        image.src = urls.get(art);
        urls.delete(art);
      }
    }
    return {
      watch(art, url) { urls.set(art, url); seen.observe(art); },
      clear() {
        seen.disconnect();
        waiting.clear();
        urls.clear();
        // Stops what is still loading, so the next folder doesn't have to wait for it.
        for (const image of [...busy]) { busy.delete(image); image.removeAttribute('src'); }
      },
    };
  })();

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
    forgetRows();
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
    if (preview) return leavePreview();
    if (trail.length) void show(trail[trail.length - 1], { back: true });
  }
  function goUp() {
    if (listing && listing.parent !== null) void show({ root: place.root, path: listing.parent });
  }

  function openEntry(entry) {
    const at = { root: place.root, path: join(place.path, entry.name) };
    if (entry.kind === 'dir') void show(at);
    else {
      visited.length = 0;
      openPreview(at, entry);
    }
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
    shown = sortEntries(query ? listing.entries.filter((entry) => entry.name.toLowerCase().includes(query)) : listing.entries, sort);
    if (!shown.length) return renderNotice(query ? `Nothing here matches “${search.value.trim()}”.` : 'This folder is empty.');
    body.replaceChildren(
      el('ul', { class: `ff-items is-${view}` }, ...shown.map((entry) => {
        if (!rows.has(entry)) rows.set(entry, el('li', {}, entryButton(entry)));
        return rows.get(entry);
      })),
      ...(listing.truncated ? [el('p', { class: 'ff-more', text: `Only the first ${listing.entries.length} items are shown.` })] : []));
  }

  function entryButton(entry) {
    const isDir = entry.kind === 'dir';
    const badge = isDir
      ? el('span', { class: 'ff-art', svg: FOLDER })
      : el('span', { class: 'ff-art' }, el('span', { class: `ff-badge is-${TONE_OF.get(entry.ext) || 'plain'}`, text: (entry.ext || 'file').slice(0, 4) }));
    if (entry.preview === 'image' && entry.size <= MAX_THUMB_BYTES) {
      thumbs.watch(badge, fileUrl({ root: place.root, path: join(place.path, entry.name) }));
    }
    const meta = isDir ? dateText(entry.mtimeMs) : `${sizeText(entry.size)} · ${dateText(entry.mtimeMs)}`;
    return el('button', { type: 'button', class: 'ff-item', title: entry.name, on: { click: () => openEntry(entry) } },
      badge, el('span', { class: 'ff-name', text: entry.name }), el('span', { class: 'ff-meta', text: meta }));
  }

  function forgetRows() {
    thumbs.clear();
    rows = new Map();
  }

  function renderNotice(text, retry) {
    body.replaceChildren(el('div', { class: 'ff-notice' }, el('p', { text }), retry && el('button', { type: 'button', class: 'ff-pill', text: 'Try again', on: { click: retry } })));
  }

  function setView(next) {
    view = next;
    save(VIEW_KEY, next);
    render();
  }

  /* ----- Preview ----- */

  /** The files next to the one shown, in the order of the folder behind it. Empty when it is from another folder. */
  function neighbours(at, entry) {
    const inPlace = at.root === place.root && at.path === join(place.path, entry.name);
    return inPlace && shown.includes(entry) ? shown.filter((other) => other.kind === 'file') : [];
  }

  function step(by) {
    if (!preview) return;
    const files = neighbours(preview.at, preview.entry);
    const next = files[files.indexOf(preview.entry) + by];
    if (files.length && next) openEntry(next);
  }

  function openPreview(at, entry, { anchor = '', scroll = 0 } = {}) {
    const from = preview?.from || document.activeElement;
    preview?.controller.abort();
    const mine = { controller: new AbortController(), from, at, entry };
    preview = mine;
    const stage = el('div', { class: 'ff-stage', tabIndex: 0 }, el('span', { class: 'ff-spin' }));
    const tools = el('div', { class: 'ff-tools' });
    const facts = [sizeText(entry.size), dateText(entry.mtimeMs)];
    const meta = el('span', { class: 'ff-meta', text: facts.join(' · ') });
    const files = neighbours(at, entry);
    const index = files.indexOf(entry);
    const prevBtn = iconButton('prev', 'Previous file', () => step(-1));
    const nextBtn = iconButton('next', 'Next file', () => step(1));
    prevBtn.disabled = index <= 0;
    nextBtn.disabled = index >= files.length - 1;
    const fullBtn = iconButton(full ? 'shrink' : 'expand', full ? 'Smaller window' : 'Fill the window', () => {
      full = !full;
      save(FULL_KEY, full ? '1' : '0');
      dialog.classList.toggle('is-full', full);
      fullBtn.innerHTML = icon(full ? 'shrink' : 'expand');
      fullBtn.title = full ? 'Smaller window' : 'Fill the window';
      fullBtn.setAttribute('aria-label', fullBtn.title);
    });
    fullBtn.classList.add('ff-full');

    previewPane.replaceChildren(
      el('header', { class: 'ff-head' }, iconButton('back', visited.length ? `Back to ${visited[visited.length - 1].entry.name}` : 'Back to folder', () => leavePreview()),
        el('div', { class: 'ff-title' }, el('h2', { text: entry.name }), meta),
        fullBtn, pill('download', 'Download', () => download(at, entry.name))),
      el('div', { class: 'ff-toolbar' },
        files.length > 1 && el('div', { class: 'ff-pager' }, prevBtn, el('span', { class: 'ff-meta', text: `${index + 1} of ${files.length}` }), nextBtn), tools),
      stage);
    previewPane.hidden = false;
    stage.focus({ preventScroll: true }); // so the keyboard scrolls it
    void showPreview({
      entry, at, stage, tools, step, anchor,
      signal: mine.controller.signal,
      urlFor: fileUrl,
      setMeta: (text) => { meta.textContent = [text, ...facts].filter(Boolean).join(' · '); },
      follow: (path, to) => void follow(path, to),
      copy: async (text) => {
        const ok = await copyText(text, dialog);
        toast(ok ? 'Copied.' : 'Copy failed.', !ok);
      },
      download: () => download(at, entry.name),
    }).then(() => { if (scroll && preview === mine) stage.scrollTop = scroll; });
  }

  /** Opens what a link in a document points to: a file on top of the document, or a folder instead of it. */
  async function follow(path, anchor) {
    const from = preview;
    if (path === null) return toast('That link leads out of the shared folder.', true);
    const parts = path.split('/');
    const name = parts.pop();
    let entry = null;
    try {
      const folder = path && await getJson(`${base}?${new URLSearchParams({ root: from.at.root, path: parts.join('/') })}`, from.controller.signal);
      entry = folder ? folder.entries.find((other) => other.name === name) : { kind: 'dir' };
    } catch (err) {
      if (!from.controller.signal.aborted) toast(err.message, true);
      return;
    }
    if (preview !== from) return;
    if (!entry) return toast(`${name} isn't there, or is kept closed.`, true);
    if (entry.kind === 'dir') {
      closePreview();
      return void show({ root: from.at.root, path });
    }
    visited.push({ at: from.at, entry: from.entry, scroll: previewPane.querySelector('.ff-stage')?.scrollTop || 0 });
    openPreview({ root: from.at.root, path }, entry, { anchor });
  }

  /** Back to the document a link was followed from, or to the folder. */
  function leavePreview() {
    const last = visited.pop();
    if (last) openPreview(last.at, last.entry, { scroll: last.scroll });
    else closePreview();
  }

  function closePreview() {
    if (!preview) return;
    const { controller, from, entry } = preview;
    preview = null;
    visited.length = 0;
    controller.abort();
    previewPane.hidden = true;
    previewPane.replaceChildren();
    const row = rows.get(entry)?.firstElementChild;
    const target = row?.isConnected ? row : from;
    if (target?.isConnected) target.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }

  /** Left and right go to the next file, unless they already do something where the focus is. */
  function arrowKey(e) {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!by || !preview || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.target.matches('input, select, video, audio')) return;
    const stage = previewPane.querySelector('.ff-stage');
    const scroller = e.target.closest('.ff-block pre, .ff-scroll, .ff-stage') || stage;
    if (scroller.scrollWidth > scroller.clientWidth + 1 || stage.classList.contains('is-zoomed')) return;
    e.preventDefault();
    step(by);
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
    arrowKey(e);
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
    thumbs.clear();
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
