// What the file browser (files-ui.js) and its previews (files-preview.js) are both built from.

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
  prev: '<path d="m14.5 17.5-5.5-5.5 5.5-5.5"/>',
  next: '<path d="m9.5 17.5 5.5-5.5-5.5-5.5"/>',
  expand: '<path d="M14 5h5v5M19 5l-6 6M10 19H5v-5M5 19l6-6"/>',
  shrink: '<path d="M19 11h-6V5M13 11l6-6M5 13h6v6M11 13l-6 6"/>',
  wrap: '<path d="M4 6h16M4 12h12.5a3 3 0 0 1 0 6H13m2.5-2.5L13 18l2.5 2.5M4 18h4"/>',
  outline: '<path d="M4 6h10M8 12h12M8 18h9"/>',
  zoom: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6M8 11h6M11 8v6"/>',
  light: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor"/>',
  open: '<path d="M13 5h6v6M19 5l-8 8M17 14v3.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 5 17.5v-9A1.5 1.5 0 0 1 6.5 7H10"/>',
  text: '<path d="M5 7V5h14v2M12 5v14M9.5 19h5"/>',
};
export const FOLDER = '<svg class="ff-folder" viewBox="0 0 64 50" aria-hidden="true"><path class="ff-folder-back" d="M4 11a7 7 0 0 1 7-7h12.6a7 7 0 0 1 5 2.1L32 9.6h21a7 7 0 0 1 7 7V39a7 7 0 0 1-7 7H11a7 7 0 0 1-7-7z"/><path class="ff-folder-front" d="M4 22a6 6 0 0 1 6-6h44a6 6 0 0 1 6 6v17a7 7 0 0 1-7 7H11a7 7 0 0 1-7-7z"/></svg>';

const TONES = {
  image: 'png jpg jpeg webp gif avif bmp heic heif svg tiff psd ico',
  media: 'mp4 mov mkv webm avi m4v mp3 m4a wav flac aac ogg',
  doc: 'md markdown pdf doc docx pages ppt pptx key xls xlsx numbers rtf epub',
  code: 'js mjs cjs ts tsx jsx py swift go rs java kt c h cpp hpp cs php rb sh zsh bash ps1 bat cmd html css scss vue svelte sql lua r',
  data: 'json jsonl yaml yml toml xml csv tsv plist ini conf lock db sqlite',
  archive: 'zip tar gz tgz 7z rar dmg pkg iso exe msi deb',
};
export const TONE_OF = new Map(Object.entries(TONES).flatMap(([tone, exts]) => exts.split(' ').map((ext) => [ext, tone])));

/** An element. File names only ever arrive as text, never as markup; `svg` takes the constants above. */
export function el(tag, { svg, on = {}, ...props } = {}, ...children) {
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

export const icon = (name) => `<svg class="ff-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
export const iconButton = (name, label, onClick) => el('button', { type: 'button', class: 'ff-tool', svg: icon(name), 'aria-label': label, title: label, on: { click: onClick } });
export const pill = (name, label, onClick, extra = '') => el('button', { type: 'button', class: `ff-pill ${extra}`, svg: icon(name), on: { click: onClick } }, el('span', { text: label }));

export function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 999.5 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

export function dateText(ms) {
  const date = new Date(ms);
  const thisYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(!thisYear && { year: 'numeric' }) });
}
