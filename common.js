// Helpers shared by popup.js and viewer.js.

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c);
  return e;
}

function fmtSize(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return `${b.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}

function fmtDur(s) {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// "1:30", "1:02:03", "90" or "90.5" -> seconds; '' -> null; anything else -> NaN.
function parseTime(str) {
  const s = String(str || '').trim().replace(',', '.');
  if (!s) return null;
  const m = /^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return NaN;
  const parts = [m[1], m[2], m[3]].filter((x) => x != null).map(Number);
  if (parts.length > 1 && parts.slice(1).some((x) => x >= 60)) return NaN; // 1:75
  return parts.reduce((a, x) => a * 60 + x, 0);
}

// Seconds as a file-name-safe time, like the helper's: 65 -> 1m05s, 3723 -> 1h02m03s.
function clockTag(t) {
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  const ss = Number.isInteger(sec) ? String(sec).padStart(2, '0') : sec.toFixed(1).padStart(4, '0');
  return (h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`) + ss + 's';
}

function sectionTag(sec) {
  return clockTag(sec.start) + '-' + (sec.end == null ? 'end' : clockTag(sec.end));
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isVideo(i) {
  return i.kind !== 'image';
}

function describe(i) {
  let title;
  let sub;
  if (i.source === 'instagram' || i.source === 'threads') {
    title = (i.user ? '@' + i.user : t('item.unknown_account')) + (i.count ? `  ·  ${i.index}/${i.count}` : '');
    const date = i.takenAt ? new Date(i.takenAt * 1000).toLocaleDateString(I18N.lang) : '';
    sub = [date, i.caption || i.code].filter(Boolean).join(' · ');
  } else if (i.kind === 'ytdlp') {
    title = i.title || i.pageTitle || i.url;
    sub = [i.user, hostOf(i.url)].filter(Boolean).join(' · ');
  } else {
    title = i.title || (i.kind === 'image' && i.caption) || i.pageTitle || i.filename;
    sub = hostOf(i.url);
  }
  const meta = [];
  if (i.width && i.height) meta.push(`${i.width}×${i.height}`);
  else if (i.height) meta.push(`${i.height}p`);
  if (i.quality) meta.push(i.quality);
  if (i.duration) meta.push(fmtDur(i.duration));
  if (i.size) meta.push(fmtSize(i.size));
  if (i.variants) meta.push(t('item.qualities', { n: i.variants }));
  return { title, sub, meta: meta.join(' · ') };
}

function kindLabel(i) {
  if (i.kind === 'hls') return 'HLS';
  if (i.kind === 'dash') return 'dash';
  if (i.kind === 'image') return 'IMG';
  if (i.kind === 'ytdlp') return 'yt-dlp';
  if (i.kind === 'zip') return 'zip';
  return (/\.([a-z0-9]{2,4})(?:[?#]|$)/i.exec(i.url) || [])[1] || 'video';
}

function thumbFor(i, cls = 'thumb') {
  const box = el('div', { class: cls });
  // Order: the site's moving preview, the images (i.thumbs, in turn), the text label.
  // When no thumbnail shows, the label explains (on hover) which ones unigrb knew and
  // what happened: "site: didn't load · page: none · frame: none".
  const failed = [];
  const explain = () => {
    if (!i.thumbFrom || typeof t !== 'function') return;
    box.title = ['site', 'page', 'frame']
      .map((f) => t('thumb.' + f) + ': ' + t(failed.includes(f) ? 'thumb.failed' : 'thumb.none'))
      .join(' · ');
  };
  const showImage = () => {
    const srcs = (i.thumbs && i.thumbs.length ? [...i.thumbs] : [i.thumb]).filter(Boolean);
    const from = i.thumbs && i.thumbFrom ? [...i.thumbFrom] : [];
    if (!srcs.length) {
      explain();
      return box.replaceChildren(kindLabel(i));
    }
    const img = el('img', { src: srcs.shift(), alt: '', referrerPolicy: 'no-referrer', loading: 'lazy', decoding: 'async' });
    let cur = from.shift();
    img.addEventListener('error', () => {
      if (cur) failed.push(cur);
      if (srcs.length) {
        cur = from.shift();
        img.src = srcs.shift();
      } else {
        explain();
        box.replaceChildren(kindLabel(i));
      }
    });
    box.replaceChildren(img);
  };
  if (i.thumbVideo) {
    // A site's hover preview: plays like a GIF, always muted.
    const v = el('video', { src: i.thumbVideo, muted: true, loop: true, autoplay: true, playsInline: true, preload: 'auto', disablePictureInPicture: true });
    v.muted = true;
    v.volume = 0;
    v.addEventListener('volumechange', () => { if (!v.muted) v.muted = true; });
    v.addEventListener('error', showImage);
    if (i.thumb) v.poster = i.thumb;
    box.append(v);
  } else {
    showImage();
  }
  return box;
}

// Why an item can't be downloaded, or null.
function blockedReason(i) {
  if (i.drm) return 'drm';
  if (i.kind === 'dash') return 'dash';
  return null;
}

// ---------- outline icons (paths adapted from Lucide, ISC license) ----------

const ICONS = {
  folder: ['M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'],
  refresh: ['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', 'M21 3v5h-5'],
  x: ['M18 6 6 18', 'm6 6 12 12'],
  copy: [{ tag: 'rect', width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }, 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'],
  check: ['M20 6 9 17l-5-5'],
  select: ['m3 17 2 2 4-4', 'm3 7 2 2 4-4', 'M13 6h8', 'M13 12h8', 'M13 18h8'],
  settings: [
    'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
    { tag: 'circle', cx: 12, cy: 12, r: 3 },
  ],
  scissors: [{ tag: 'circle', cx: 6, cy: 6, r: 3 }, 'M8.12 8.12 12 12', 'M20 4 8.12 15.88', { tag: 'circle', cx: 6, cy: 18, r: 3 }, 'M14.8 14.8 20 20'],
  external: ['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'],
};

function icon(name, size = 16) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  const attrs = {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'icon',
  };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  for (const part of ICONS[name] || []) {
    const shape = typeof part === 'string' ? { tag: 'path', d: part } : part;
    const e = document.createElementNS(NS, shape.tag);
    for (const [k, v] of Object.entries(shape)) if (k !== 'tag') e.setAttribute(k, v);
    svg.append(e);
  }
  return svg;
}

// A small square button with just an icon and a tooltip.
function iconButton(name, title, onclick, cls = '') {
  const b = el('button', { class: ('icon-btn ' + cls).trim(), title, onclick });
  b.setAttribute('aria-label', title);
  b.append(icon(name));
  return b;
}

// Open a finished download. Must run straight from a click (browsers require a
// user gesture for downloads.open), so nothing is awaited before the call.
// Returns a promise that resolves to true, or false when the file is gone.
// Without the helper: a yt-dlp command to paste into a terminal. Same quality choices and
// file naming as the helper. Double quotes work in bash, zsh, fish, PowerShell and cmd.
function ytdlpCommand(url, quality, referer, section) {
  const q = String(quality || 'best');
  const args = ['yt-dlp'];
  if (q === 'mp3') args.push('-f', '"ba/b"', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
  else if (q === 'm4a') args.push('-f', '"ba[ext=m4a]/ba/b"', '-x', '--audio-format', 'm4a');
  else {
    args.push('-f', '"bv*+ba/b"');
    if (/^\d+$/.test(q)) args.push('-S', 'res:' + q);
    args.push('--merge-output-format', 'mp4');
  }
  const part = section ? ` [${sectionTag(section)}]` : '';
  const name = q === 'mp3' || q === 'm4a' ? `%(title).150B [%(id)s]${part}.%(ext)s` : `%(title).150B [%(id)s]${part}_%(height)sp.%(ext)s`;
  // Only a part (needs ffmpeg); exact cuts re-encode it.
  if (section) args.push('--download-sections', `"*${section.start}-${section.end == null ? 'inf' : section.end}"`);
  if (section && section.exact) args.push('--force-keyframes-at-cuts');
  if (referer) args.push('--referer', `"${String(referer).replace(/"/g, '%22')}"`);
  args.push('--embed-metadata', '-o', `"${name}"`, `"${String(url).replace(/"/g, '%22')}"`);
  return args.join(' ');
}

function openHistoryEntry(h) {
  if (h.downloadId != null && chrome.downloads && chrome.downloads.open) {
    let p;
    try {
      p = chrome.downloads.open(h.downloadId);
    } catch (e) {
      return Promise.resolve(false);
    }
    return Promise.resolve(p).then(() => true, () => false);
  }
  return chrome.runtime.sendMessage({ type: 'openFile', hist: h.id }).then((r) => !(r && r.error), () => false);
}

function showHistoryEntry(h) {
  if (h.downloadId != null && chrome.downloads && chrome.downloads.show) {
    try {
      chrome.downloads.show(h.downloadId);
      return;
    } catch {
      /* fall through to the helper */
    }
  }
  chrome.runtime.sendMessage({ type: 'revealFile', hist: h.id }).catch(() => {});
}
