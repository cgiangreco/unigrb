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
    title = (i.user ? '@' + i.user : 'unknown account') + (i.count ? `  ·  ${i.index}/${i.count}` : '');
    const date = i.takenAt ? new Date(i.takenAt * 1000).toLocaleDateString() : '';
    sub = [date, i.caption || i.code].filter(Boolean).join(' · ');
  } else if (i.kind === 'ytdlp') {
    title = i.title || i.pageTitle || i.url;
    sub = [i.user, hostOf(i.url)].filter(Boolean).join(' · ');
  } else {
    title = i.title || i.pageTitle || i.filename;
    sub = hostOf(i.url);
  }
  const meta = [];
  if (i.width && i.height) meta.push(`${i.width}×${i.height}`);
  else if (i.height) meta.push(`${i.height}p`);
  if (i.quality) meta.push(i.quality);
  if (i.duration) meta.push(fmtDur(i.duration));
  if (i.size) meta.push(fmtSize(i.size));
  if (i.variants) meta.push(`${i.variants} qualities`);
  return { title, sub, meta: meta.join(' · ') };
}

function kindLabel(i) {
  if (i.kind === 'hls') return 'HLS';
  if (i.kind === 'dash') return 'DASH';
  if (i.kind === 'image') return 'IMG';
  if (i.kind === 'ytdlp') return 'yt-dlp';
  return (/\.([a-z0-9]{2,4})(?:[?#]|$)/i.exec(i.url) || [])[1] || 'video';
}

function thumbFor(i, cls = 'thumb') {
  const box = el('div', { class: cls });
  if (i.thumb) {
    const img = el('img', { src: i.thumb, alt: '', referrerPolicy: 'no-referrer', loading: 'lazy', decoding: 'async' });
    img.addEventListener('error', () => box.replaceChildren(kindLabel(i)));
    box.append(img);
  } else {
    box.append(kindLabel(i));
  }
  return box;
}

// Why an item can't be downloaded, or null.
function blockedReason(i) {
  if (i.drm) return 'DRM';
  if (i.kind === 'dash') return 'DASH';
  return null;
}
