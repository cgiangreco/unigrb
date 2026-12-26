// Service worker: keeps the per-tab list of found media, sniffs media responses
// on the network, and starts downloads.

// Translations for the toolbar tooltip. Firefox loads i18n.js as a background script
// before this one (see tools/build.py).
if (typeof I18N === 'undefined' && typeof importScripts === 'function') importScripts('i18n.js');

const EXT_ORIGIN = chrome.runtime.getURL('');
const KINDS = new Set(['video', 'image', 'hls', 'dash', 'ytdlp']);
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'flv', 'avi', 'ogv']);
const MEDIA_EXT = /\.(mp4|m4v|webm|mov|mkv|m3u8|mpd)(?:[?#]|$)/i;
// Instagram/Facebook CDNs only serve split DASH tracks to the player; the page
// data (extractor.js) gives the full files, so don't list the sniffed pieces.
const SKIP_SNIFF_HOSTS = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;
const CDN_KEY_BY_PATH = /(^|\.)(cdninstagram\.com|fbcdn\.net|twimg\.com)$/i;
const MAX_ITEMS_PER_TAB = 3000;

const STR_FIELDS = ['source', 'title', 'user', 'code', 'id', 'caption', 'thumb', 'quality', 'mime', 'referer', 'fp'];
const NUM_FIELDS = ['takenAt', 'index', 'count', 'width', 'height', 'duration', 'size', 'variants', 'frameId'];
const BOOL_FIELDS = ['drm', 'preview'];

// ---------- state (mirrored to storage.session so it survives worker restarts) ----------

// tabId -> {
//   items:   { [key]: item },
//   hidden:  { [key]: true },        playlists that belong to a master playlist
//   visible: { [frameId]: tokens },  what each frame has on screen, in screen order
//   seq:     number,                 detection counter
// }
const state = new Map();
let ready = null;

function init() {
  ready ??= chrome.storage.session.get(null).then((all) => {
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('tab:') && !state.has(Number(k.slice(4)))) state.set(Number(k.slice(4)), v);
    }
  }).catch(() => {}).then(() => verdictsReady);
  return ready;
}

function tabState(tabId) {
  let s = state.get(tabId);
  if (!s) {
    s = { items: {}, hidden: {} };
    state.set(tabId, s);
  }
  return s;
}

const dirty = new Set();
let saveTimer = 0;

function save(tabId) {
  dirty.add(tabId);
  if (!saveTimer) saveTimer = setTimeout(flushSave, 400);
}

async function flushSave() {
  saveTimer = 0;
  const set = {};
  const remove = [];
  for (const id of dirty) {
    const s = state.get(id);
    if (s) set['tab:' + id] = s;
    else remove.push('tab:' + id);
  }
  dirty.clear();
  try {
    if (Object.keys(set).length) await chrome.storage.session.set(set);
    if (remove.length) await chrome.storage.session.remove(remove);
  } catch (e) {
    console.warn('unigrb: could not save state', e);
  }
}

function clearTab(tabId) {
  grabsPerTab.delete(tabId);
  if (!state.has(tabId)) return;
  state.delete(tabId);
  save(tabId);
  updateBadge(tabId);
}

// Badge, setting "number on the icon" (badge): both (default), videos, photos.
// both: "videos · pictures" ("3 · 5"), only the videos when there are no pictures ("3").
// A badge is one short text in one color, so when both don't fit (more than 4 digits,
// "123 · 45") it shows the videos and the tooltip still has both.
let badgeMode = 'both';
chrome.storage.local.get('badge').then((r) => {
  badgeMode = r.badge || 'both';
  for (const id of state.keys()) updateBadge(id);
}).catch(() => {});

function updateBadge(tabId) {
  const s = state.get(tabId);
  let v = 0;
  let p = 0;
  if (s) for (const i of Object.values(s.items)) if (!i.webPage) i.kind === 'image' ? p++ : v++;
  const short = (n) => (n > 999 ? '999+' : n ? String(n) : '');
  let text;
  if (badgeMode === 'videos') text = short(v);
  else if (badgeMode === 'photos') text = short(p);
  else {
    // Thin spaces around the dot keep the numbers apart without taking a full space.
    text = p ? `${v}\u2009·\u2009${p}` : short(v);
    if (p && String(v).length + String(p).length > 4) text = short(v);
  }
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  const title = v || p ? `unigrb · ${t('popup.videos')}: ${v} · ${t('popup.photos')}: ${p}` : 'unigrb';
  chrome.action.setTitle({ tabId, title }).catch(() => {});
}

// Tooltip language: the setting, and again when it changes.
I18N.init().then(() => {
  for (const id of state.keys()) updateBadge(id);
}).catch(() => {});
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.badge) {
    badgeMode = ch.badge.newValue || 'both';
    for (const id of state.keys()) updateBadge(id);
  }
  if (area === 'local' && ch.lang) I18N.init().then(() => {
    for (const id of state.keys()) updateBadge(id);
  }).catch(() => {});
});

chrome.action.setBadgeBackgroundColor({ color: '#7c3aed' }).catch(() => {});

// Must match keyOf() in extractor.js.
function keyOf(url) {
  try {
    const x = new URL(url);
    if (MEDIA_EXT.test(x.pathname) || CDN_KEY_BY_PATH.test(x.hostname)) return x.origin + x.pathname;
    return x.href;
  } catch {
    return url;
  }
}

function normalize(raw) {
  if (!raw || typeof raw.url !== 'string' || !/^https?:\/\//i.test(raw.url) || raw.url.length > 8192) return null;
  if (!KINDS.has(raw.kind)) return null;
  const out = { url: raw.url, kind: raw.kind, key: keyOf(raw.url) };
  const maxLen = (f) => (f === 'thumb' ? (String(raw.thumb).startsWith('data:') ? 40000 : 4096) : f === 'referer' ? 4096 : 300);
  for (const f of STR_FIELDS) if (typeof raw[f] === 'string' && raw[f] && raw[f].length <= maxLen(f)) out[f] = raw[f];
  if (out.referer && !/^https?:\/\//i.test(out.referer)) delete out.referer;
  for (const f of NUM_FIELDS) if (Number.isFinite(Number(raw[f])) && raw[f] !== null && raw[f] !== '') out[f] = Number(raw[f]);
  for (const f of BOOL_FIELDS) if (typeof raw[f] === 'boolean') out[f] = raw[f];
  // Thumbnails: web addresses, or a small snapshot the page took of its playing video.
  if (out.thumb && !/^https?:\/\//i.test(out.thumb) && !/^data:image\/(jpeg|png|webp);base64,/i.test(out.thumb)) delete out.thumb;
  if (out.thumb && out.thumb.startsWith('data:')) {
    out.frame = out.thumb; // a snapshot: only a fallback, never ahead of the site's own thumbnail
    delete out.thumb;
  }
  return out;
}

// The tokens extractor.js reports for visible media; an item matches any of its own.
function tokensOf(item) {
  const t = ['key:' + item.key];
  if (item.code) t.push('code:' + item.code);
  if (item.id) t.push('id:' + item.id);
  return t;
}

function visibleSet(s) {
  const out = new Map(); // token -> position on screen
  if (!s.visible) return out;
  const frames = Object.keys(s.visible).map(Number).sort((a, b) => a - b); // top frame first
  for (const f of frames) for (const t of s.visible[f]) if (!out.has(t)) out.set(t, out.size);
  return out;
}

function onVisible(tabId, frameId, tokens) {
  const s = tabState(tabId);
  s.visible ??= {};
  const prev = new Set(s.visible[frameId] || []);
  if (tokens.length) s.visible[frameId] = tokens;
  else delete s.visible[frameId];
  // Items that just came into view count as "seen" now.
  const entered = new Map();
  tokens.forEach((t, i) => {
    if (!prev.has(t)) entered.set(t, i);
  });
  if (entered.size) {
    const now = Date.now();
    for (const it of Object.values(s.items)) {
      let pos = Infinity;
      for (const t of tokensOf(it)) if (entered.has(t)) pos = Math.min(pos, entered.get(t));
      if (pos !== Infinity) {
        it.seenAt = now;
        it.seenPos = pos;
      }
    }
  }
  save(tabId);
}

// Entries without a thumbnail get the one their frame reported (see extractor.js).
// Only to the entry that is actually playing: the file with that address, or, for a
// stream player (blob: address), stream entries. Never to other clips of the frame
// (hover previews would get the main video's length).
function giveFrameThumb(s, it) {
  const f = s.frameThumbs && s.frameThumbs[it.frameId];
  if (!f || it.frame) return false;
  const match = f.src ? keyOf(f.src) === it.key : it.kind === 'hls' || it.kind === 'dash';
  if (!match) return false;
  it.frame = f.thumb;
  if (!it.width && f.width) it.width = f.width;
  if (!it.height && f.height) it.height = f.height;
  if (!it.duration && f.duration) it.duration = f.duration;
  return true;
}

function onFrameThumb(tabId, frameId, f) {
  const s = tabState(tabId);
  s.frameThumbs ??= {};
  s.frameThumbs[frameId] = f;
  let changed = false;
  for (const it of Object.values(s.items)) if (it.frameId === frameId && giveFrameThumb(s, it)) changed = true;
  if (changed) save(tabId);
}

function addItems(tabId, items, meta = {}) {
  const s = tabState(tabId);
  const vis = visibleSet(s);
  const now = Date.now();
  let changed = false;
  for (const raw of items) {
    const it = normalize(raw);
    if (!it || s.hidden[it.key]) continue;
    const cur = s.items[it.key];
    if (!cur) giveFrameThumb(s, it);
    if (!cur && it.fp && Object.values(s.items).some((x) => x.fp === it.fp)) {
      s.hidden[it.key] = true; // the same stream is already listed
      continue;
    }
    if (cur) {
      // The player requesting a file again means it is (still) on screen.
      if (raw.source === 'network' && it.kind === 'video' && now - (cur.seenAt || 0) > 3000) {
        cur.seenAt = now;
        cur.seenPos = 0;
        changed = true;
      }
      // Same file seen again: keep the freshest URL (signed links expire) and fill in gaps.
      if (cur.url !== it.url) {
        cur.url = it.url;
        changed = true;
      }
      for (const [f, v] of Object.entries(it)) {
        if (cur[f] == null) {
          cur[f] = v;
          changed = true;
        }
      }
      // Page data beats network sniffing for naming.
      if (cur.source === 'network' && it.source && it.source !== 'network') {
        cur.source = it.source;
        changed = true;
      }
      continue;
    }
    it.detectedAt = now;
    it.seq = s.seq = (s.seq || 0) + 1;
    // Already on screen before its data arrived (e.g. just opened a post), or
    // requested by a player.
    let pos = Infinity;
    for (const t of tokensOf(it)) if (vis.has(t)) pos = Math.min(pos, vis.get(t));
    if (pos !== Infinity || (it.source === 'network' && it.kind === 'video')) {
      it.seenAt = now;
      it.seenPos = pos === Infinity ? 0 : pos;
    }
    if (meta.pageUrl) it.pageUrl = String(meta.pageUrl).slice(0, 2048);
    if (meta.pageTitle) it.pageTitle = String(meta.pageTitle).slice(0, 300);
    s.items[it.key] = it;
    changed = true;
    queueWebPageCheck(tabId, it);
    queueFrameGrab(tabId, it);
  }
  const keys = Object.keys(s.items);
  if (keys.length > MAX_ITEMS_PER_TAB) {
    keys.sort((a, b) => s.items[a].detectedAt - s.items[b].detectedAt);
    for (const k of keys.slice(0, keys.length - MAX_ITEMS_PER_TAB)) delete s.items[k];
  }
  if (mergeSameUrl(s)) changed = true;
  if (changed) {
    save(tabId);
    updateBadge(tabId);
  }
}

// Two entries with the exact same address (e.g. a signed link updated to the newest
// one that another entry already had): one entry. The older one stays (its history
// and saved ✓), filled in with what the other knew. "yt-dlp this page" entries
// (key with #) are a different action and stay separate.
function mergeSameUrl(s) {
  const byUrl = new Map();
  let changed = false;
  const list = Object.values(s.items).sort((a, b) => (a.detectedAt || 0) - (b.detectedAt || 0));
  for (const it of list) {
    if (it.key.includes('#')) continue;
    const keep = byUrl.get(it.url);
    if (!keep) {
      byUrl.set(it.url, it);
      continue;
    }
    for (const [f, v] of Object.entries(it)) if (keep[f] == null) keep[f] = v;
    if ((it.seenAt || 0) > (keep.seenAt || 0)) {
      keep.seenAt = it.seenAt;
      keep.seenPos = it.seenPos;
    }
    s.hidden[it.key] = true;
    delete s.items[it.key];
    changed = true;
  }
  return changed;
}

// Many sites only hand out their files to requests from their own pages (the page as
// Referer). unigrb's own requests for a file (the check below, the download, the popup
// thumbnail, the zip page) get that page through a session rule for exactly that
// address. The site's own player already sends that page, so nothing changes for it.
const REF_RULE_BASE = 2000000; // stream pages use 100000..1099999
const REF_RULES_MAX = 300;
const refRules = new Map(); // url -> rule id
let refNext = 0;
let refQueue = Promise.resolve();

function refererFor(it) {
  const r = it.referer || it.pageUrl || '';
  return /^https?:\/\//i.test(r) ? r : '';
}

// Only for files whose check showed they need it (needsReferer).
function allowReferer(it) {
  const referer = refererFor(it);
  const url = it.url;
  if (!referer || !/^https?:\/\//i.test(url) || /[*^|]/.test(url) || url.length > 2000 || refRules.has(url)) return refQueue;
  const id = REF_RULE_BASE + (refNext++ % REF_RULES_MAX);
  for (const [u, rid] of refRules) if (rid === id) refRules.delete(u); // reuse the oldest slot
  refRules.set(url, id);
  refQueue = refQueue.then(() => chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{
      id,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: referer }] },
      condition: { urlFilter: '|' + url + '|', resourceTypes: ['xmlhttprequest', 'media', 'other', 'image'] },
    }],
  })).catch((e) => console.warn('unigrb: referer rule', e));
  return refQueue;
}

// One file through the zip page, unzipped, with the page as referrer.
async function openFilePage(item, opts = {}) {
  await allowReferer(item);
  const t = await tabInfo(opts.tabId);
  const path = baseNameFor(item) + '.' + extFor(item);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await chrome.storage.session.set({
    ['zip:' + id]: { single: true, files: [{ url: item.url, path, source: item.source }], name: path, meta: histMeta(item), private: !!(t && t.incognito) },
  });
  await openPage('zip.html', id, opts.tabId);
  return { opened: true };
}

// Streams and files without a thumbnail: with the helper, ffmpeg takes one frame.
// Frames are only a fallback behind the site's own thumbnails (see sortedItems).
const grabCache = new Map(); // url key -> frame (kept across page reloads, newest 200)
const grabbing = new Set(); // url keys being grabbed
const grabsPerTab = new Map(); // tab -> frames asked for since the page loaded

function queueFrameGrab(tabId, it) {
  if (it.frame || it.drm || it.preview || grabbing.has(it.key) || !(it.kind === 'hls' || it.kind === 'video')) return;
  if (grabCache.has(it.key)) {
    it.frame = grabCache.get(it.key);
    return;
  }
  const n = grabsPerTab.get(tabId) || 0;
  if (n >= 15) return;
  grabsPerTab.set(tabId, n + 1);
  grabbing.add(it.key);
  // Right away (a short pause lets the page's own data arrive first); streams first,
  // as ffmpeg needs longest for them.
  setTimeout(() => grabFrame(tabId, it.key).catch(() => {}).finally(() => grabbing.delete(it.key)), it.kind === 'hls' ? 300 : 800);
}

async function grabFrame(tabId, key) {
  const it = state.get(tabId) && state.get(tabId).items[key];
  // Also on pages with their own thumbnail: that one may only load on the site itself,
  // and the frame is the last fallback in the popup (see the thumbnail order in sortedItems).
  if (!it || it.frame || it.webPage || !(await helperAvailable())) return;
  const referer = it.kind === 'hls' || it.needsReferer ? refererFor(it) : '';
  const r = await helperRequest({ cmd: 'thumb', url: it.url, referer, ua: navigator.userAgent });
  const cur = state.get(tabId) && state.get(tabId).items[key];
  if (!cur || cur.frame || !r || typeof r.thumb !== 'string' || !/^data:image\/jpeg;base64,/.test(r.thumb) || r.thumb.length > 40000) return;
  cur.frame = r.thumb;
  grabCache.set(key, r.thumb);
  if (grabCache.size > 200) grabCache.delete(grabCache.keys().next().value);
  save(tabId);
}

// Some addresses only work inside the site's player: requested like a download (no
// page as referrer), the server sends a web page instead of the video. New video
// entries are checked by their first bytes; those get webPage: true, and the popup
// tucks them away at the bottom. Not for big sites whose video servers always answer.
const NO_PAGE_CHECK = /(^|\.)(cdninstagram\.com|instagram\.com|fbcdn\.net|facebook\.com|twimg\.com|x\.com|googlevideo\.com|youtube\.com|ytimg\.com|tiktokcdn\.com|tiktokcdn-us\.com|threads\.(net|com))$/i;
const pageCheckQueue = [];
// Check results per address key, kept for the browser session so a page reload shows
// the same thing at once: 'video', 'page' (gives a web page) or 'referer' (needs the
// page as referrer). Failed or timed-out checks aren't kept: they're tried again.
let verdicts = null;
const verdictsReady = chrome.storage.session.get('pageVerdicts')
  .then((r) => (verdicts = new Map(Object.entries(r.pageVerdicts || {}))))
  .catch(() => (verdicts = new Map()));
async function setVerdict(key, v) {
  await verdictsReady;
  if (verdicts.get(key) === v) return;
  verdicts.delete(key);
  verdicts.set(key, v);
  while (verdicts.size > 1000) verdicts.delete(verdicts.keys().next().value);
  await chrome.storage.session.set({ pageVerdicts: Object.fromEntries(verdicts) });
}
function rememberWebPage(key) {
  return setVerdict(key, 'page');
}
function applyVerdict(it, v) {
  if (v === 'page') it.webPage = true;
  else if (v === 'referer') it.needsReferer = true;
}
const pageChecking = new Set(); // keys being checked right now
let pageCheckRunning = 0;

function queueWebPageCheck(tabId, it) {
  if (it.kind !== 'video' || !/^https?:/i.test(it.url)) return;
  if (verdicts && verdicts.has(it.key)) return applyVerdict(it, verdicts.get(it.key));
  if (pageChecking.has(it.key)) return;
  let host = '';
  try {
    host = new URL(it.url).hostname;
  } catch {
    return;
  }
  if (NO_PAGE_CHECK.test(host)) return;
  pageChecking.add(it.key);
  pageCheckQueue.push([tabId, it.key]);
  pumpPageChecks();
}

function pumpPageChecks() {
  while (pageCheckRunning < 3 && pageCheckQueue.length) {
    const [tabId, key] = pageCheckQueue.shift();
    const it = state.get(tabId) && state.get(tabId).items[key];
    if (!it) {
      pageChecking.delete(key);
      continue;
    }
    pageCheckRunning++;
    (async () => {
      // First without a referrer (many servers block foreign ones but allow none);
      // only if that gives a web page, again with the page as referrer.
      let page = await servesWebPage(it.url);
      let verdict = page === null ? null : page ? 'page' : 'video';
      if (page && refererFor(it)) {
        await allowReferer(it);
        const again = await servesWebPage(it.url);
        if (again === false) verdict = 'referer';
        else if (again === null) verdict = null;
      }
      if (!verdict) return; // unreachable or too slow: tried again next time
      await setVerdict(key, verdict);
      // Apply to this entry wherever it is listed (it may have been re-added).
      for (const [tid, st] of state) {
        const cur = st.items[key];
        if (!cur) continue;
        applyVerdict(cur, verdict);
        if (verdict !== 'video') {
          save(tid);
          updateBadge(tid);
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        pageChecking.delete(key);
        pageCheckRunning--;
        pumpPageChecks();
      });
  }
}

async function servesWebPage(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, {
      credentials: 'include', cache: 'no-store', referrerPolicy: 'no-referrer', signal: ctrl.signal,
      headers: { Accept: 'video/*,audio/*,*/*;q=0.8' }, // exactly what the download asks for
    });
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (/text\/html|application\/xhtml/.test(ct)) return true;
    if (!r.body) return false;
    const reader = r.body.getReader();
    const { value } = await reader.read();
    reader.cancel().catch(() => {});
    const head = new TextDecoder().decode((value || new Uint8Array()).slice(0, 300)).trimStart().toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html');
  } catch {
    return null; // unreachable or too slow: unknown
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

async function tabMeta(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    return { pageUrl: t.url, pageTitle: t.title };
  } catch {
    return {};
  }
}

// ---------- network sniffing ----------

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId >= 0) init().then(() => clearTab(d.tabId));
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

chrome.webRequest.onHeadersReceived.addListener(
  onHeaders,
  { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'object', 'other'] },
  ['responseHeaders'],
);

function onHeaders(d) {
  if (d.tabId < 0 || d.statusCode >= 400) return;
  // Our own requests (stream page, playlist probes): Chromium sets initiator, Firefox originUrl.
  if (/^(chrome|moz)-extension:\/\//.test(d.initiator || d.originUrl || '')) return;
  let u;
  try {
    u = new URL(d.url);
  } catch {
    return;
  }
  if (!/^https?:$/.test(u.protocol) || SKIP_SNIFF_HOSTS.test(u.hostname)) return;
  if (/[?&](bytestart|byteend|range)=/i.test(u.search)) return;

  const h = {};
  for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value || '';
  const ct = (h['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = ((/\.([a-z0-9]{2,5})$/i.exec(u.pathname) || [])[1] || '').toLowerCase();

  let size = 0;
  const cr = /\/(\d+)\s*$/.exec(h['content-range'] || '');
  if (cr) size = Number(cr[1]);
  else if (d.statusCode === 200) size = Number(h['content-length']) || 0;

  let kind = null;
  if (/mpegurl/.test(ct) || ext === 'm3u8') kind = 'hls';
  else if (ct === 'application/dash+xml' || ext === 'mpd') kind = 'dash';
  else if (ext === 'ts' || ext === 'm4s' || ct === 'video/mp2t' || ct === 'video/iso.segment') return; // segments
  else if (ct.startsWith('video/') || ((!ct || ct.includes('octet-stream')) && VIDEO_EXTS.has(ext))) {
    if (d.type === 'media' || d.type === 'main_frame' || d.type === 'sub_frame' || d.type === 'object') kind = 'video';
    // Full files fetched by script (not chunks): require a known extension and a real size.
    else if (d.statusCode === 200 && size >= 5e6 && VIDEO_EXTS.has(ext)) kind = 'video';
  }
  if (!kind) return;

  // The frame that asked for it: video servers of embedded players often only accept
  // requests coming from that frame, so the stream page sends it as Referer/Origin.
  const from = d.documentUrl || d.originUrl || (d.initiator && d.initiator !== 'null' ? d.initiator + '/' : '');
  const item = { url: d.url, kind, source: 'network', mime: ct || undefined, size: size || undefined, referer: /^https?:/.test(from) ? from : undefined, frameId: d.frameId };
  init().then(async () => {
    const meta = await tabMeta(d.tabId);
    if (kind === 'hls') await probePlaylist(d.tabId, item);
    if (!state.has(d.tabId) || !tabState(d.tabId).hidden[keyOf(item.url)]) addItems(d.tabId, [item], meta);
  });
}

// Same stream under different addresses (tokens, mirrors, a second loader): the
// pieces a playlist lists identify it. Address paths only, without query tokens.
function playlistPrint(lines, base) {
  const refs = [];
  for (const l of lines) {
    const x = l.trim();
    if (!x || x.startsWith('#')) continue;
    try {
      refs.push(new URL(x, base).pathname);
    } catch {
      /* ignore */
    }
    if (refs.length >= 4) break;
  }
  if (!refs.length) return undefined;
  let h = 5381;
  for (const c of refs.join('|')) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
  return 'p' + h.toString(36) + refs.length;
}

function hlsAttrs(s) {
  const o = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) o[m[1]] = m[3] ?? m[2];
  return o;
}

// Look inside a sniffed .m3u8: list master playlists once and hide their
// variant/rendition playlists, flag DRM, compute duration.
// given: the playlist text when the page already loaded it (no second request needed).
async function probePlaylist(tabId, item, given) {
  const s = tabState(tabId);
  if (s.items[keyOf(item.url)]) return;
  let text = given || '';
  if (!text) {
    try {
      const r = await fetch(item.url, { credentials: 'include' });
      if (r.ok) text = await r.text();
    } catch {
      return;
    }
  }
  if (!text.includes('#EXTM3U')) return;
  if (/#EXT-X-(SESSION-)?KEY:[^\n]*(METHOD=SAMPLE-AES|KEYFORMAT="(?!identity")[^"]+")/i.test(text)) item.drm = true;

  const lines = text.split(/\r?\n/);
  item.fp = playlistPrint(lines, item.url);
  // Live streams (cam widgets, live TV) never end: yt-dlp would record forever and hold
  // up every other download. unigrb saves finished videos, so they stay off the list.
  const probe = {};
  if (await isLive(text, lines, item.url, probe)) {
    s.hidden[keyOf(item.url)] = true;
    save(tabId);
    return;
  }
  if (text.includes('#EXT-X-STREAM-INF')) {
    let variants = 0;
    let best = null;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = hlsAttrs(l.slice(18));
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
        if (j >= lines.length) break;
        hide(s, new URL(lines[j].trim(), item.url).href);
        variants++;
        const [w, hgt] = (a.RESOLUTION || '').split('x').map(Number);
        if (hgt && (!best || hgt > best.h)) best = { w, h: hgt };
        i = j;
      } else if (l.startsWith('#EXT-X-MEDIA:') || l.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
        const a = hlsAttrs(l.slice(l.indexOf(':') + 1));
        if (a.URI) hide(s, new URL(a.URI, item.url).href);
      }
    }
    item.variants = variants;
    if (probe.duration) item.duration = probe.duration; // from the first variant
    if (best) {
      item.width = best.w;
      item.height = best.h;
    }
  } else {
    const dur = playlistLength(lines);
    if (dur) item.duration = dur;
  }
  save(tabId);
}

// A media playlist without an end marker is live. For a master playlist, look at its
// first variant. Unreadable variant: assume not live.
function liveMedia(text) {
  return text.includes('#EXTINF') && !text.includes('#EXT-X-ENDLIST') && !/#EXT-X-PLAYLIST-TYPE:\s*VOD/i.test(text);
}

function playlistLength(lines) {
  let dur = 0;
  for (const l of lines) if (l.startsWith('#EXTINF:')) dur += parseFloat(l.slice(8)) || 0;
  return Math.round(dur);
}

// out.duration: the length, read from the first variant of a master playlist.
async function isLive(text, lines, base, out = {}) {
  if (!text.includes('#EXT-X-STREAM-INF')) return liveMedia(text);
  const i = lines.findIndex((l) => l.startsWith('#EXT-X-STREAM-INF'));
  const next = lines.slice(i + 1).find((l) => l.trim() && !l.trim().startsWith('#'));
  if (!next) return false;
  try {
    const r = await fetch(new URL(next.trim(), base).href, { credentials: 'include' });
    if (!r.ok) return false;
    const variant = await r.text();
    if (liveMedia(variant)) return true;
    out.duration = playlistLength(variant.split(/\r?\n/)) || undefined;
    return false;
  } catch {
    return false;
  }
}

function markCancelled(id) {
  if (jobs[id]) jobs[id].status = 'cancelled';
  histUpdate((e) => e.jobId === id && e.status === 'running', { status: 'cancelled' });
  saveJobs();
}

function hide(s, url) {
  const k = keyOf(url);
  s.hidden[k] = true;
  delete s.items[k];
}

// ---------- downloads ----------

function clean(str, max = 120) {
  const s = String(str)
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return s || 'video';
}

function lastSeg(url) {
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(p).replace(/\.[a-z0-9]{2,5}$/i, '');
  } catch {
    return '';
  }
}

function extFor(item) {
  let ext = '';
  try {
    ext = ((/\.([a-z0-9]{2,5})$/i.exec(new URL(item.url).pathname) || [])[1] || '').toLowerCase();
  } catch {
    /* ignore */
  }
  const ok = item.kind === 'image'
    ? ['jpg', 'jpeg', 'png', 'webp', 'heic', 'gif', 'avif']
    : ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'flv', 'avi', 'ogv'];
  if (ok.includes(ext)) return ext;
  if (item.kind === 'image') {
    // pbs.twimg.com/media/…?format=png
    let f = '';
    try {
      f = (new URL(item.url).searchParams.get('format') || '').toLowerCase();
    } catch {
      /* ignore */
    }
    if (ok.includes(f)) return f === 'jpeg' ? 'jpg' : f;
  }
  if (item.mime === 'video/webm') return 'webm';
  return item.kind === 'image' ? 'jpg' : 'mp4';
}

// "_1080p" from the video's size, using the smaller side (1080x1920 -> 1080p).
// Not for photos, and not for streams: the stream page adds the quality you pick there.
function resTag(item) {
  if (item.kind !== 'video') return '';
  const w = Number(item.width) || 0;
  const h = Number(item.height) || 0;
  const p = w && h ? Math.min(w, h) : h;
  if (p) return `_${p}p`;
  return item.quality ? '_' + item.quality.toLowerCase() : ''; // facebook hd/sd without a size
}

// Returns the path relative to the Downloads folder, without extension.
function baseNameFor(item) {
  if (item.source === 'instagram' || item.source === 'threads') {
    const dir = (item.source === 'instagram' ? 'Instagram' : 'Threads') + '/' + clean(item.user || 'unknown', 60) + '/';
    const date = item.takenAt ? new Date(item.takenAt * 1000).toISOString().slice(0, 10) : '';
    const idx = item.index ? String(item.index).padStart(2, '0') : '';
    const name = [date, item.code, idx].filter(Boolean).join('_') || lastSeg(item.url);
    return dir + clean(name) + resTag(item);
  }
  // Pictures from a page: their own file name (all pictures of one page would
  // otherwise share its title).
  if (item.kind === 'image') return clean(item.title || lastSeg(item.url) || item.pageTitle || 'picture');
  return clean(item.title || item.pageTitle || lastSeg(item.url)) + resTag(item);
}

// "Instagram-someuser-2026-12-20_2215.zip", or "unigrb-2026-12-20_2215.zip" for a mix.
function zipName(list) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const top = new Set(list.map((f) => f.path.split('/')[0]));
  const users = new Set(list.map((f) => f.user || ''));
  const parts = [];
  if (top.size === 1 && list[0].path.includes('/')) parts.push([...top][0]);
  if (parts.length && users.size === 1 && list[0].user) parts.push(clean(list[0].user, 60));
  return (parts.length ? parts.join('-') : 'unigrb') + '-' + stamp + '.zip';
}

async function download(item, opts = {}) {
  // Only a part of the video: yt-dlp cuts it (helper only; files and streams too).
  if (opts.section) {
    if (item.drm) throw new Error('err.drm');
    if (!['ytdlp', 'video', 'hls'].includes(item.kind)) throw new Error('err.section_kind');
    const h = await helperInfo();
    if (!h.ok) throw new Error('err.section_helper_missing');
    if (!h.sections) throw new Error('err.section_helper_old');
    // Setting "cutting parts": fast (default) or exact.
    const { cuts } = await chrome.storage.local.get('cuts');
    opts = { ...opts, section: { ...opts.section, exact: cuts === 'exact' } };
    if (item.kind === 'ytdlp') return startYtdlp(item, opts.quality, opts.tabId, opts);
    return startYtdlp(item, 'best', opts.tabId, { ...opts, title: baseNameFor(item).split('/').pop() });
  }
  if (item.kind === 'ytdlp') return startYtdlp(item, opts.quality, opts.tabId, opts);
  // opts.conflict: 'replace' (overwrite / delete the old file) or 'keep' (keep both)
  // opts.replaces: history id of the earlier download this one replaces
  const conflictAction = opts.conflict === 'replace' ? 'overwrite' : 'uniquify';
  const replaces = opts.conflict === 'replace' && opts.replaces ? opts.replaces : undefined;
  if (item.kind === 'dash') throw new Error('err.dash');
  if (item.drm) throw new Error('err.drm');
  // Files the site only gives with its page as referrer: a browser download can't send
  // one (and the browser's header rules don't reach downloads). yt-dlp sends it; without
  // the helper the file page fetches the file itself (the rules apply there).
  if (item.kind === 'video' && item.needsReferer) {
    if (await helperAvailable()) return startYtdlp(item, 'best', opts.tabId, { ...opts, title: baseNameFor(item).split('/').pop() });
    return openFilePage(item, opts);
  }
  if (item.kind === 'hls' && (await helperAvailable())) {
    // With the helper, yt-dlp downloads streams: no extra tab, progress in the popup,
    // and one .mp4 even when sound and picture come separately.
    return startYtdlp(item, opts.quality || 'best', opts.tabId, { ...opts, title: baseNameFor(item).split('/').pop() });
  }
  if (item.kind === 'hls') {
    // The stream page records the finished file in the history itself.
    const t = await tabInfo(opts.tabId);
    const job = { url: item.url, filename: baseNameFor(item), referer: item.referer || item.pageUrl || '', meta: histMeta(item), conflictAction, replaces, private: !!(t && t.incognito) };
    // The job stays out of the tab address (and so out of the browsing history).
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await chrome.storage.session.set({ ['hls:' + id]: job });
    await openPage('hls.html', id, opts.tabId);
    return { opened: true };
  }
  const filename = baseNameFor(item) + '.' + extFor(item);
  // Several at once: ask for no "save as" dialog per file. Firefox honours that; Chromium
  // browsers still show it when "ask where to save" is on, so downloadMany also waits
  // for each dialog to be answered before starting the next.
  const extra = opts.many ? { saveAs: false } : {};
  const src = await tabInfo(opts.tabId);
  const priv = !!(src && src.incognito);
  if (priv && BROWSER === 'firefox') extra.incognito = true; // keeps it out of Firefox's download list
  if (item.needsReferer) await allowReferer(item);
  // A browser download asks for a web page (like opening the address); some sites
  // answer that with their page and only give the file to players. Ask for the file.
  extra.headers = [{ name: 'Accept', value: item.kind === 'image' ? 'image/*,*/*;q=0.8' : 'video/*,audio/*,*/*;q=0.8' }];
  const start = async (o) => {
    try {
      return await chrome.downloads.download(o);
    } catch (e) {
      if (!o.headers || /filename/i.test(String(e && e.message))) throw e;
      const { headers, ...rest } = o; // header refused: plain download
      return chrome.downloads.download(rest);
    }
  };
  let id;
  try {
    id = await start({ url: item.url, filename, conflictAction, ...extra });
  } catch (e) {
    if (!/filename/i.test(String(e && e.message))) throw e;
    id = await start({ url: item.url, conflictAction, ...extra });
  }
  await histAdd({ ...histMeta(item), method: 'browser', downloadId: id, file: filename, rel: filename, status: 'running', replaces, private: priv || undefined });
  return { id };
}

// ---------- download history (chrome.storage.local.history, newest first) ----------

const HISTORY_MAX = 500;
let histQueue = Promise.resolve();

// What a history entry remembers about the item it came from.
function histMeta(item) {
  const m = { key: item.key, url: item.url, kind: item.kind, source: item.source };
  for (const f of ['title', 'pageTitle', 'pageUrl', 'thumb', 'user', 'code', 'index', 'count', 'width', 'height']) {
    if (item[f] != null) m[f] = item[f];
  }
  if (!m.title) m.title = item.pageTitle || lastSeg(item.url);
  return m;
}

// Two lists: the history (local storage) and downloads from private windows (session
// storage, forgotten when the browser closes; never shown in settings).
// All writes go through one queue so concurrent updates don't clobber each other.
// fn(list, isPrivateList) returns the new list (or nothing to keep it).
function histMutate(fn) {
  histQueue = histQueue.then(async () => {
    const { history = [] } = await chrome.storage.local.get('history');
    const nextH = fn(history, false);
    if (nextH && nextH !== history) await chrome.storage.local.set({ history: nextH.slice(0, HISTORY_MAX) });
    else if (nextH) await chrome.storage.local.set({ history: history.slice(0, HISTORY_MAX) });
    const { privHistory = [] } = await chrome.storage.session.get('privHistory');
    const nextP = fn(privHistory, true);
    if (nextP) await chrome.storage.session.set({ privHistory: nextP.slice(0, HISTORY_MAX) });
  }).catch((e) => console.warn('unigrb: history', e));
  return histQueue;
}

// Both lists, newest first.
async function allHistory() {
  const { history = [] } = await chrome.storage.local.get('history');
  const { privHistory = [] } = await chrome.storage.session.get('privHistory');
  return privHistory.length ? [...privHistory, ...history].sort((a, b) => b.at - a.at) : history;
}

function histAdd(entry) {
  const e = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), at: Date.now(), ...entry };
  const priv = !!e.private;
  return histMutate((h, isPriv) => (isPriv === priv ? [e, ...h] : h)).then(() => e);
}

// Tab details: private window? which window? (for history and where tabs open)
async function tabInfo(tabId) {
  if (tabId == null || tabId < 0) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

// Our pages (stream, zip) open next to the video's tab, in its window when allowed:
// Chromium never opens extension pages in private windows and uses a normal one.
async function openPage(page, id, tabId) {
  const url = chrome.runtime.getURL(page) + '#' + id;
  const t = await tabInfo(tabId);
  if (t) {
    try {
      return await chrome.tabs.create({ url, windowId: t.windowId, index: t.index + 1 });
    } catch {
      /* not allowed in that window */
    }
  }
  return chrome.tabs.create({ url });
}

function histUpdate(match, patch) {
  return histMutate((h) => h.map((e) => (match(e) ? { ...e, ...patch } : e)));
}

async function histGet(id) {
  return (await allHistory()).find((e) => e.id === id);
}

// A finished download that replaces an earlier one: drop the old history entry and,
// if the old file has a different name (e.g. 480p -> 1080p), delete the old file.
async function finishReplace(match) {
  await histQueue;
  const history = await allHistory();
  const e = history.find(match);
  if (!e || !e.replaces || e.status !== 'complete') return;
  const old = history.find((x) => x.id === e.replaces);
  await histMutate((h) => h.filter((x) => x.id !== e.replaces).map((x) => {
    if (x.id !== e.id) return x;
    const { replaces, ...rest } = x;
    return rest;
  }));
  if (!old || !old.file || old.file === e.file || old.status !== 'complete') return;
  if (old.method === 'browser' && old.downloadId != null) {
    try {
      await chrome.downloads.removeFile(old.downloadId);
      return;
    } catch {
      /* not in the browser's download list anymore: try the helper */
    }
  }
  await helperRequest({ cmd: 'delete', path: old.file }).catch(() => {});
}

// A network hiccup: try that download once more before showing "retry".
async function retryOnce(downloadId, error) {
  await histQueue;
  const history = await allHistory();
  const e = history.find((x) => x.downloadId === downloadId);
  if (!e) return;
  if (e.retried || !e.rel) {
    await histUpdate((x) => x.id === e.id, { status: 'error', error });
    return;
  }
  await new Promise((r) => setTimeout(r, 1500));
  try {
    const id = await chrome.downloads.download({ url: e.url, filename: e.rel, conflictAction: 'uniquify', saveAs: false });
    await histUpdate((x) => x.id === e.id, { downloadId: id, retried: true, status: 'running' });
  } catch {
    await histUpdate((x) => x.id === e.id, { status: 'error', error });
  }
}

// Resolves once a download is past its "save as" dialog (or had none), was cancelled
// there, or after a timeout, so several dialogs never pile up.
const startWaiters = new Map();
async function waitForStart(id, ms = 300000) {
  const done = new Promise((resolve) => {
    startWaiters.set(id, resolve);
    setTimeout(() => {
      if (startWaiters.delete(id)) resolve();
    }, ms);
  });
  const [d] = await Promise.resolve().then(() => chrome.downloads.search({ id })).catch(() => [{ filename: '?' }]);
  if (!d || d.filename || d.state !== 'in_progress') {
    const w = startWaiters.get(id);
    if (w) {
      startWaiters.delete(id);
      w();
    }
  }
  return done;
}
function startedWaiter(id) {
  const w = startWaiters.get(id);
  if (w) {
    startWaiters.delete(id);
    w();
  }
}

// Cancelled in the "save as" dialog: the browser just erases the download.
chrome.downloads.onErased.addListener((id) => {
  startedWaiter(id);
  histUpdate((e) => e.downloadId === id && e.status === 'running', { status: 'cancelled' });
});

// Fix entries stuck at "running" (events missed, browser restarted): ask the browser.
async function reconcileRunning() {
  const history = await allHistory();
  const stale = history.filter((e) => e.status === 'running' && e.method === 'browser' && e.downloadId != null && Date.now() - e.at > 5000);
  for (const e of stale.slice(0, 50)) {
    const [d] = await chrome.downloads.search({ id: e.downloadId }).catch(() => [null]);
    if (!d) await histUpdate((x) => x.id === e.id, { status: 'cancelled' });
    else if (d.state === 'complete') await histUpdate((x) => x.id === e.id, { status: 'complete', file: d.filename || e.file });
    else if (d.state === 'interrupted') await histUpdate((x) => x.id === e.id, { status: d.error === 'USER_CANCELED' ? 'cancelled' : 'error', error: d.error });
  }
}

// Some servers answer a download from outside their player with a web page. Don't keep
// that as "saved": delete the file and say what happened.
async function checkNotVideo(id) {
  const [d] = await chrome.downloads.search({ id }).catch(() => []);
  if (!d || !/^text\/html/i.test(d.mime || '')) return false;
  chrome.downloads.removeFile(id).catch(() => {});
  await histUpdate((e) => e.downloadId === id, { status: 'error', error: 'err.not_video' });
  // Tuck the entry away like the ones the check found, also after page reloads.
  const key = keyOf(d.url || '');
  rememberWebPage(key);
  for (const [tabId, st] of state) {
    const it = st.items[key];
    if (it && !it.webPage) {
      it.webPage = true;
      save(tabId);
      updateBadge(tabId);
    }
  }
  return true;
}

// Track browser downloads to completion (or failure) and remember the real path.
chrome.downloads.onChanged.addListener((d) => {
  if (d.filename || d.state) startedWaiter(d.id);
  const patch = {};
  if (d.filename && d.filename.current) patch.file = d.filename.current;
  if (d.state && d.state.current === 'complete') patch.status = 'complete';
  if (d.state && d.state.current === 'interrupted') {
    const error = (d.error && d.error.current) || 'interrupted';
    if (/^(NETWORK_|SERVER_FAILED|SERVER_NO_RANGE)/.test(error)) {
      retryOnce(d.id, error);
      return;
    }
    patch.status = error === 'USER_CANCELED' ? 'cancelled' : 'error';
    patch.error = error;
  }
  if (Object.keys(patch).length) {
    histUpdate((e) => e.downloadId === d.id, patch).then(async () => {
      if (patch.status !== 'complete') return;
      if (await checkNotVideo(d.id)) return;
      finishReplace((e) => e.downloadId === d.id);
    });
  }
});

// ---------- yt-dlp helper (native messaging) ----------

const HOST_NAME = 'com.unigrb.ytdlp';
// Which browser's cookies yt-dlp should borrow for sign-in-only videos.
const BROWSER = navigator.userAgent.includes('Firefox') ? 'firefox'
  : (navigator.brave || (navigator.userAgentData?.brands || []).some((b) => /brave/i.test(b.brand))) ? 'brave'
  : navigator.userAgent.includes('Edg/') ? 'edge'
  : navigator.userAgent.includes('Vivaldi') ? 'vivaldi'
  : navigator.userAgent.includes('OPR/') ? 'opera'
  : 'chrome';
const QUALITIES = ['best', '2160', '1440', '1080', '720', '480', '360', 'mp3', 'm4a'];
let port = null;
let pingWaiters = [];
// jobId -> { id, key, tabId, url, title, quality, status, stage, percent, speed, eta, file, folder, error, startedAt }
let jobs = {};
let jobsLoaded = null;
let jobsTimer = 0;

function loadJobs() {
  jobsLoaded ??= chrome.storage.session.get('jobs').then((r) => {
    jobs = { ...(r.jobs || {}), ...jobs };
    // A worker restart loses the helper connection; downloads still finish on disk.
    for (const j of Object.values(jobs)) {
      if (j.status === 'running' && !port) {
        j.status = 'unknown';
        j.stage = 'err.lost';
      }
    }
  }).catch(() => {});
  return jobsLoaded;
}

function saveJobs() {
  if (jobsTimer) return;
  jobsTimer = setTimeout(() => {
    jobsTimer = 0;
    // Keep the 100 newest.
    const list = Object.values(jobs).sort((a, b) => b.startedAt - a.startedAt);
    jobs = Object.fromEntries(list.slice(0, 100).map((j) => [j.id, j]));
    chrome.storage.session.set({ jobs }).catch(() => {});
  }, 250);
}

function helperMissing(err) {
  return /not found|forbidden|specified native messaging host/i.test(err || '')
    ? 'err.helper_missing'
    : 'err.helper_stopped::' + (err || 'unknown error');
}

// Request/reply over the helper connection (open, reveal).
let reqSeq = 0;
const replyWaiters = new Map();
function helperRequest(msg) {
  return new Promise((resolve) => {
    const req = ++reqSeq;
    replyWaiters.set(req, resolve);
    try {
      nativePort().postMessage({ ...msg, req });
    } catch (e) {
      replyWaiters.delete(req);
      resolve({ error: helperMissing(String(e && e.message)) });
    }
    setTimeout(() => {
      if (replyWaiters.delete(req)) resolve({ error: 'err.helper_timeout' });
    }, 15000);
  });
}

function nativePort() {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onNative);
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError && chrome.runtime.lastError.message;
    port = null;
    for (const w of pingWaiters) w({ error: helperMissing(err) });
    pingWaiters = [];
    for (const w of replyWaiters.values()) w({ error: helperMissing(err) });
    replyWaiters.clear();
    for (const j of Object.values(jobs)) {
      if (j.status === 'running') {
        j.status = 'error';
        j.error = helperMissing(err);
      }
    }
    saveJobs();
  });
  return port;
}

function onNative(m) {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'pong') {
    for (const w of pingWaiters) w(m);
    pingWaiters = [];
    return;
  }
  if (m.type === 'reply') {
    const w = replyWaiters.get(m.req);
    if (w) {
      replyWaiters.delete(m.req);
      w(m);
    }
    return;
  }
  const j = jobs[m.job];
  if (!j) return;
  if (m.type === 'progress') {
    j.stage = m.stage || j.stage;
    if (typeof m.percent === 'number') j.percent = m.percent;
    // A part "to the end": no percentage, how much is done instead (seconds of video).
    j.done = typeof m.done === 'number' ? m.done : undefined;
    j.speed = m.speed || '';
    j.eta = m.eta || '';
  } else if (m.type === 'done') {
    j.status = 'done';
    j.percent = 100;
    j.file = m.file || '';
    j.folder = m.folder || '';
    histUpdate((e) => e.jobId === j.id, { status: 'complete', file: j.file, folder: j.folder })
      .then(() => finishReplace((e) => e.jobId === j.id));
  } else if (m.type === 'cancelled') {
    markCancelled(j.id);
    return;
  } else if (m.type === 'error') {
    j.status = 'error';
    j.error = String(m.error || 'failed').slice(0, 500);
    histUpdate((e) => e.jobId === j.id, { status: 'error', error: j.error });
  }
  saveJobs();
}

// Is the helper installed? Cached briefly; the popup asks every time it opens.
let helperCache = null;
async function helperAvailable() {
  return (await helperInfo()).ok;
}

// ok: the helper answers. sections: it can download only a part (older helpers would
// ignore the part and download the whole video).
async function helperInfo() {
  if (helperCache && Date.now() - helperCache.at < 30000) return helperCache;
  const r = await pingHelper();
  const ok = !(r && r.error === 'err.helper_missing');
  helperCache = { ok, sections: !!(r && r.sections), at: Date.now() };
  return helperCache;
}

// A part of the video from the popup: { start, end } in seconds, end null = to the end.
function cleanSection(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const start = Number(raw.start) || 0;
  const end = raw.end == null || raw.end === '' ? null : Number(raw.end);
  if (!Number.isFinite(start) || start < 0 || (end !== null && (!Number.isFinite(end) || end <= start))) throw new Error('err.section_invalid');
  if (start === 0 && end === null) return undefined; // the whole video
  return { start, end };
}

function pingHelper() {
  return new Promise((resolve) => {
    try {
      pingWaiters.push(resolve);
      nativePort().postMessage({ cmd: 'ping' });
    } catch (e) {
      resolve({ error: helperMissing(String(e && e.message)) });
    }
    setTimeout(() => resolve({ error: 'err.helper_timeout' }), 20000);
  });
}

async function startYtdlp(item, quality, tabId, opts = {}) {
  const conflict = opts.conflict === 'replace' ? 'replace' : 'keep';
  const replaces = conflict === 'replace' && opts.replaces ? opts.replaces : undefined;
  await loadJobs();
  if (!QUALITIES.includes(quality)) {
    quality = (await chrome.storage.local.get('ytQuality')).ytQuality || 'best';
  }
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  jobs[id] = {
    id, key: item.key, tabId, url: item.url, title: item.title || item.pageTitle || item.url,
    quality, status: 'running', stage: 'starting', percent: 0, startedAt: Date.now(),
    section: opts.section,
  };
  saveJobs();
  const src = await tabInfo(tabId);
  await histAdd({ ...histMeta(item), method: 'ytdlp', jobId: id, quality, section: opts.section, status: 'running', replaces, private: (src && src.incognito) || undefined });
  const folder = item.source === 'youtube' ? 'YouTube' : item.kind === 'hls' ? 'Streams' : 'yt-dlp';
  try {
    nativePort().postMessage({
      cmd: 'download', job: id, url: item.url, quality, folder, browser: BROWSER, conflict,
      // A stream found on a page: yt-dlp needs the frame's address, and a readable name.
      referer: item.referer || (item.kind === 'hls' || item.needsReferer ? item.pageUrl : undefined),
      title: opts.title || (item.source === 'yt-dlp' && /#ytdlp/.test(item.key) ? item.title : undefined),
      ...(opts.section ? { section: opts.section } : {}),
    });
  } catch (e) {
    jobs[id].status = 'error';
    jobs[id].error = helperMissing(String(e && e.message));
    saveJobs();
  }
  return { job: id };
}

// The stream on this tab yt-dlp should get: the one on screen / most recent, not DRM.
function pageStream(tabId) {
  const s = state.get(tabId);
  if (!s) return null;
  const list = sortedItems(s).filter((i) => i.kind === 'hls' && !i.drm);
  return list[0] || null;
}

function latestJobs() {
  const byKey = {};
  for (const j of Object.values(jobs)) if (!byKey[j.key] || j.startedAt > byKey[j.key].startedAt) byKey[j.key] = j;
  return byKey;
}

// Order: what is on screen now (in screen order), then the rest by when it was
// last on screen, then never-seen items newest-found first. Carousel parts stay
// in their own order.
function sortedItems(s) {
  const vis = visibleSet(s);
  const items = Object.values(s.items).map((i) => {
    let vp = Infinity;
    for (const t of tokensOf(i)) if (vis.has(t)) vp = Math.min(vp, vis.get(t));
    return { ...i, filename: baseNameFor(i), onScreen: vp !== Infinity, vp };
  });
  items.sort((a, b) =>
    (a.preview ? 1 : 0) - (b.preview ? 1 : 0) // hover previews after the real videos
    || a.vp - b.vp
    || (b.vp === Infinity ? (b.seenAt || 0) - (a.seenAt || 0) : 0)
    || (a.code && a.code === b.code ? (a.index || 0) - (b.index || 0) : 0)
    || (a.seenPos ?? 0) - (b.seenPos ?? 0)
    || (b.seq || b.detectedAt || 0) - (a.seq || a.detectedAt || 0));
  for (const i of items) delete i.vp;
  bestQualityOnly(items);
  linkPreviews(items, !!s.pageThumb);
  // Thumbnails in a fixed order, each one the fallback for the one before (the popup
  // tries them in turn): the entry's own from the site (page data, the player's cover),
  // the page's thumbnail on a page about one video, then a frame (the playing video's
  // snapshot, or the helper's). Frames never push out the site's own.
  for (const i of items) {
    const page = s.pageThumb && !i.preview && !i.webPage && (i.kind === 'hls' || i.kind === 'video') ? s.pageThumb : null;
    // Where each came from, for the popup's explanation when none loads.
    const pairs = [];
    for (const [src, from] of [[i.thumb, 'site'], [page, 'page'], [i.frame, 'frame']]) {
      if (src && !pairs.some((p) => p[0] === src)) pairs.push([src, from]);
    }
    i.thumbFrom = pairs.map((p) => p[1]);
    if (!pairs.length) continue;
    i.thumbs = pairs.map((p) => p[0]);
    i.thumb = i.thumbs[0];
  }
  return items;
}

// Hover previews (tiny silent clips) as moving thumbnails: for themselves, and for the
// video with the same name (abc123_preview.webm -> abc123.mp4).
function nameStem(url) {
  const n = lastSeg(url).toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/(^|[_.\-\s])(preview|thumbs?|teaser|trailer|hover|small|mini|\d{3,4}p)(?=$|[_.\-\s])/g, '$1')
    .replace(/[_.\-\s]+/g, '');
  return n.length >= 4 && !/^(video|index|master|playlist|media|stream)$/.test(n) ? n : '';
}

// The same video in several qualities (240P_1000K_123.mp4, 720P_4000K_123.mp4 in one
// folder): one entry, the best quality that works (not folded), like stream variants.
function qualityGroup(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/');
    const file = decodeURIComponent(parts.pop()).toLowerCase();
    const m = /^(.*?)\.([a-z0-9]{2,5})$/.exec(file);
    if (!m) return null;
    const res = /(?:^|[_.\-])(\d{3,4})p(?=$|[_.\-])/.exec(m[1]);
    if (!res) return null;
    const stem = m[1]
      .replace(/(^|[_.\-])\d{3,4}p(?=$|[_.\-])/g, '$1')
      .replace(/(^|[_.\-])\d{2,5}k(?=$|[_.\-])/g, '$1')
      .replace(/[_.\-]+/g, '');
    if (stem.length < 3) return null;
    return { group: u.origin + parts.join('/') + '/' + stem + '.' + m[2], res: Number(res[1]) };
  } catch {
    return null;
  }
}

function bestQualityOnly(items) {
  const groups = new Map();
  for (const i of items) {
    if (i.kind !== 'video' || i.key.includes('#')) continue;
    const q = qualityGroup(i.url);
    if (!q) continue;
    i._res = q.res;
    if (!groups.has(q.group)) groups.set(q.group, []);
    groups.get(q.group).push(i);
  }
  const drop = new Set();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.webPage ? 1 : 0) - (b.webPage ? 1 : 0) || b._res - a._res);
    const keep = list[0];
    for (const other of list.slice(1)) {
      for (const f of ['thumb', 'frame', 'duration', 'title', 'user']) if (keep[f] == null && other[f] != null) keep[f] = other[f];
      drop.add(other);
    }
    keep.qualities = list.length;
  }
  for (const i of items) delete i._res;
  if (drop.size) {
    const kept = items.filter((i) => !drop.has(i));
    items.length = 0;
    items.push(...kept);
  }
}

// A short clip: marked as a preview by the page, or a small file (webm under 4 MB,
// anything else under 1.5 MB), also when only seen in network traffic.
function isClip(i) {
  if (i.kind !== 'video' || i.webPage) return false;
  if (i.preview) return true;
  return !!i.size && (i.size < 1.5e6 || (i.size < 4e6 && /\.webm(?:[?#]|$)/i.test(i.url)));
}

// Setting "moving thumbnails from the site's preview clips" (experimental, off by default).
let previewsOn = false;
chrome.storage.local.get('previews').then((r) => (previewsOn = !!r.previews)).catch(() => {});
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.previews) previewsOn = !!ch.previews.newValue;
});

// videoPage: the page said it is about one video (see pageThumb in extractor.js).
function linkPreviews(items, videoPage) {
  if (!previewsOn) return;
  const clips = items.filter(isClip);
  if (!clips.length) return;
  const byStem = new Map();
  for (const c of clips) {
    c.preview = true; // label, and sorted after the real videos (see the next list)
    c.thumbVideo = c.url;
    const st = nameStem(c.url);
    if (st && !byStem.has(st)) byStem.set(st, c.url);
  }
  // A single clip on a page about one video belongs to that video (names differ: page
  // data gives the real title, network entries the tab title). With several clips (a
  // list page), only file names are matched.
  const only = videoPage && clips.length === 1 ? clips[0] : null;
  for (const i of items) {
    if (i.preview || i.webPage || !(i.kind === 'video' || i.kind === 'hls')) continue;
    const p = byStem.get(nameStem(i.url)) || (only ? only.url : null);
    if (p) i.thumbVideo = p;
  }
  items.sort((a, b) => (a.preview ? 1 : 0) - (b.preview ? 1 : 0)); // stable: keeps the order otherwise
}

// ---------- messages ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg, sender).then(
    (r) => sendResponse(r ?? { ok: true }),
    (e) => sendResponse({ error: String((e && e.message) || e) }),
  );
  return true;
});

async function handle(msg, sender) {
  await init();
  if (!msg || typeof msg !== 'object') return null;

  if (msg.type === 'found') {
    if (!sender.tab || sender.tab.id < 0 || !Array.isArray(msg.items)) return null;
    const tabId = sender.tab.id;
    const meta = { pageUrl: sender.tab.url, pageTitle: sender.tab.title };
    for (const i of msg.items) if (i && typeof i === 'object') i.frameId = sender.frameId || 0;
    // Playlists the page loaded, with their text: look inside without fetching again.
    const playlists = msg.items.filter((i) => i && i.kind === 'hls' && typeof i.m3u8 === 'string' && i.m3u8.length < 2e6);
    addItems(tabId, msg.items.filter((i) => !playlists.includes(i)), meta);
    if (playlists.length) {
      (async () => {
        for (const raw of playlists) {
          const it = normalize(raw);
          if (!it) continue;
          await probePlaylist(tabId, it, raw.m3u8);
          if (!tabState(tabId).hidden[it.key]) addItems(tabId, [it], meta);
        }
      })().catch((e) => console.warn('unigrb: playlist', e));
    }
    return null;
  }
  if (msg.type === 'pageThumb') {
    if (!sender.tab || sender.tab.id < 0 || sender.frameId) return null;
    const thumb = String(msg.thumb || '');
    if (!/^https?:\/\//i.test(thumb) || thumb.length > 4096) return null;
    const s = tabState(sender.tab.id);
    if (s.pageThumb !== thumb) {
      s.pageThumb = thumb;
      save(sender.tab.id);
    }
    return null;
  }
  if (msg.type === 'frameThumb') {
    if (!sender.tab || sender.tab.id < 0) return null;
    const thumb = String(msg.thumb || '');
    if (!/^https?:\/\//i.test(thumb) && !/^data:image\/jpeg;base64,/.test(thumb)) return null;
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : undefined);
    const src = /^https?:\/\//i.test(String(msg.src || '')) ? String(msg.src) : undefined;
    onFrameThumb(sender.tab.id, sender.frameId || 0, { thumb, src, width: num(msg.width), height: num(msg.height), duration: num(msg.duration) });
    return null;
  }
  if (msg.type === 'visible') {
    if (!sender.tab || sender.tab.id < 0 || !Array.isArray(msg.tokens)) return null;
    const tokens = msg.tokens.filter((t) => typeof t === 'string' && t.length < 2100).slice(0, 200);
    onVisible(sender.tab.id, sender.frameId || 0, tokens);
    return null;
  }

  // Everything below is only for the extension's own pages (popup, HLS page).
  if (!sender.url || !sender.url.startsWith(EXT_ORIGIN)) return { error: 'forbidden' };
  const s = state.get(msg.tabId);

  switch (msg.type) {
    case 'list': {
      await loadJobs();
      await reconcileRunning();
      const byKey = latestJobs();
      const items = s ? sortedItems(s) : [];
      const history = await allHistory();
      const histByKey = {};
      const histByUrl = {};
      for (const e of history) {
        if (e.key && !histByKey[e.key]) histByKey[e.key] = e; // newest first
        if (e.url && !histByUrl[e.url]) histByUrl[e.url] = e;
      }
      for (const i of items) {
        if (byKey[i.key]) i.job = byKey[i.key];
        // By address too: an entry merged into another (same address) keeps its saved ✓.
        const h = histByKey[i.key] || (!i.key.includes('#') && histByUrl[i.url]);
        if (h) i.hist = h;
      }
      return { items };
    }
    case 'ping':
      return pingHelper();
    case 'helperStatus':
      return (({ ok, sections }) => ({ ok, sections }))(await helperInfo());
    case 'ytdlpPage': {
      // Fallback for any site yt-dlp knows: download the tab's page URL.
      const t = await chrome.tabs.get(msg.tabId);
      if (!t || !/^https?:/.test(t.url || '')) throw new Error('err.no_page');
      // yt-dlp can't run the page's player: if unigrb saw a stream there, hand it that.
      const stream = pageStream(msg.tabId);
      if (stream) {
        const item = { ...stream, kind: 'ytdlp', source: 'yt-dlp', title: t.title, key: stream.key + '#ytdlp', url: stream.url };
        // Own list entry (same address as the stream, so not via addItems) to show progress.
        const st = tabState(msg.tabId);
        st.seq = (st.seq || 0) + 1;
        st.items[item.key] = { ...item, seenAt: Date.now(), seq: st.seq };
        save(msg.tabId);
        return startYtdlp(item, msg.quality, msg.tabId);
      }
      addItems(msg.tabId, [{ url: t.url, kind: 'ytdlp', source: /youtube\.com|youtu\.be/.test(t.url) ? 'youtube' : 'yt-dlp', title: t.title }],
        { pageUrl: t.url, pageTitle: t.title });
      const item = tabState(msg.tabId).items[keyOf(t.url)];
      if (!item) throw new Error('err.add_page');
      item.seenAt = Date.now();
      return startYtdlp(item, msg.quality, msg.tabId);
    }
    case 'cancelJob': {
      const j = jobs[msg.job];
      if (port && j && j.status === 'running') {
        port.postMessage({ cmd: 'cancel', job: msg.job });
        // If the helper doesn't confirm (stuck or gone), end it in the list anyway.
        setTimeout(() => {
          if (jobs[msg.job] && jobs[msg.job].status === 'running') markCancelled(msg.job);
        }, 5000);
      } else {
        markCancelled(msg.job); // no helper connection: nothing left to stop
      }
      return { ok: true };
    }
    case 'openFile':
    case 'revealFile': {
      // yt-dlp files: the helper opens them (browser downloads use downloads.open/show directly).
      const e = await histGet(msg.hist);
      if (!e || !(e.file || e.folder)) throw new Error('err.unknown_download');
      const r = await helperRequest({ cmd: msg.type === 'openFile' ? 'open' : 'reveal', path: e.file || e.folder });
      if (r.error) return { error: r.error };
      if (r.ok === false) return { error: r.missing ? 'missing' : (r.detail || 'failed') };
      return { ok: true };
    }
    case 'histAdd': {
      // From the stream page after it saved a file.
      const e = msg.entry || {};
      if (typeof e.url !== 'string') throw new Error('err.unknown_download');
      const added = await histAdd({ ...e, method: 'browser' });
      if (added.replaces) await finishReplace((x) => x.id === added.id);
      return added;
    }
    case 'histRemove':
      await histMutate((h) => h.filter((e) => e.id !== msg.id));
      return { ok: true };
    case 'histClear':
      await histMutate(() => []);
      return { ok: true };
    case 'clear':
      clearTab(msg.tabId);
      chrome.storage.session.remove('parts:' + msg.tabId).catch(() => {});
      return { ok: true };
    case 'download': {
      const item = s && s.items[msg.key];
      if (!item) throw new Error('err.not_found');
      return download(item, { quality: msg.quality, tabId: msg.tabId, conflict: msg.conflict, replaces: msg.replaces, section: cleanSection(msg.section) });
    }
    case 'downloadMany': {
      let started = 0;
      const errors = [];
      // With msg.selected (the popup always sends it), streams (each opens its stream
      // tab) and yt-dlp items (in msg.quality) are included; otherwise direct files only.
      for (const key of msg.keys || []) {
        const item = s && s.items[key];
        if (!item || item.kind === 'dash' || item.drm) continue;
        if (!msg.selected && (item.kind === 'hls' || item.kind === 'ytdlp')) continue;
        try {
          const r = await download(item, { quality: msg.quality, tabId: msg.tabId, many: true });
          started++;
          if (r && r.id != null) await waitForStart(r.id).catch(() => {}); // one save dialog at a time
          await new Promise((r) => setTimeout(r, 120)); // be gentle with the site
        } catch (e) {
          errors.push(String((e && e.message) || e));
        }
      }
      return { started, errors };
    }
    case 'zipMany': {
      // Direct files into one zip, built by zip.html; paths like Instagram/user/file.mp4.
      const list = [];
      for (const key of msg.keys || []) {
        const item = s && s.items[key];
        if (!item || (item.kind !== 'video' && item.kind !== 'image') || item.drm) continue;
        if (item.needsReferer) await allowReferer(item);
        list.push({ url: item.url, path: baseNameFor(item) + '.' + extFor(item), source: item.source, user: item.user });
      }
      if (!list.length) throw new Error('err.not_found');
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const src = await tabInfo(msg.tabId);
      await chrome.storage.session.set({ ['zip:' + id]: { files: list, name: zipName(list), private: !!(src && src.incognito) } });
      await openPage('zip.html', id, msg.tabId);
      return { opened: true, n: list.length };
    }
    default:
      return { error: 'unknown message' };
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove('parts:' + tabId).catch(() => {}); // part times set in the popup
  init().then(() => clearTab(tabId));
});
