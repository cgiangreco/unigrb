// Downloads an HLS (.m3u8) stream: fetches every segment, decrypts AES-128 if
// needed, joins them in order and saves one file (.ts, or .mp4 for fMP4 streams).
// SAMPLE-AES / Widevine / FairPlay (DRM) streams are not supported.

const $ = (s) => document.querySelector(s);
// The job comes from session storage (key in the address), so its details stay out of
// the browsing history.
let job = {};
async function loadJob() {
  const id = location.hash.slice(1);
  if (!/^[a-z0-9]{6,20}$/.test(id)) return;
  job = (await chrome.storage.session.get('hls:' + id))['hls:' + id] || {};
}
const ctrl = new AbortController();
let ruleId = null;
let busy = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (t, cls) => {
  const line = document.createElement('div');
  line.textContent = t;
  if (cls) line.className = cls;
  $('#log').append(line);
};
const setStatus = (t, cls) => {
  $('#status').textContent = t;
  $('#status').className = cls || '';
};
const mb = (b) => (b / 1048576).toFixed(1) + ' MB';

window.addEventListener('beforeunload', (e) => {
  if (busy) e.preventDefault();
});
window.addEventListener('unload', removeRule);

// Send the page's Referer/Origin with our requests: many CDNs refuse requests without them.
async function addRefererRule() {
  if (!job.referer || !/^https?:/.test(job.referer)) return;
  try {
    const tab = await chrome.tabs.getCurrent();
    ruleId = 100000 + (tab.id % 1000000);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [{
        id: ruleId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'referer', operation: 'set', value: job.referer },
            { header: 'origin', operation: 'set', value: new URL(job.referer).origin },
          ],
        },
        condition: { tabIds: [tab.id], resourceTypes: ['xmlhttprequest'] },
      }],
    });
  } catch (e) {
    console.warn('Could not set Referer rule', e);
    ruleId = null;
  }
}

function removeRule() {
  if (ruleId != null) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
  ruleId = null;
}

async function get(url, { range, text } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const headers = range ? { Range: `bytes=${range[0]}-${range[1]}` } : {};
      const r = await fetch(url, { headers, signal: ctrl.signal, credentials: 'include', cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return text ? await r.text() : new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      if (ctrl.signal.aborted || attempt >= 3) throw e;
      await sleep(700 * (attempt + 1));
    }
  }
}

function attrs(s) {
  const o = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) o[m[1]] = m[3] ?? m[2];
  return o;
}

function nextUri(lines, i) {
  let j = i + 1;
  while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
  return j;
}

function parseMaster(text, base) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  const audio = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = attrs(l.slice(18));
      const j = nextUri(lines, i);
      if (j >= lines.length) break;
      variants.push({
        uri: new URL(lines[j].trim(), base).href,
        bw: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0,
        res: a.RESOLUTION || '',
        audio: a.AUDIO || null,
      });
      i = j;
    } else if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = attrs(l.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) {
        audio.push({ group: a['GROUP-ID'], uri: new URL(a.URI, base).href, def: a.DEFAULT === 'YES', name: a.NAME || a.LANGUAGE || '' });
      }
    }
  }
  return { variants, audio };
}

function hexIv(hex) {
  const h = hex.replace(/^0x/i, '').padStart(32, '0');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

function seqIv(n) {
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint32(8, Math.floor(n / 2 ** 32));
  dv.setUint32(12, n >>> 0);
  return out;
}

function parseRange(spec, uri, lastEnd) {
  const [len, off] = spec.split('@').map(Number);
  const start = Number.isFinite(off) ? off : (lastEnd.get(uri) || 0);
  lastEnd.set(uri, start + len);
  return [start, start + len - 1];
}

function parseMedia(text, base) {
  if (/#EXT-X-KEY:[^\n]*(METHOD=SAMPLE-AES|KEYFORMAT="(?!identity")[^"]+")/i.test(text)) {
    throw new Error(t('h.drm'));
  }
  const lines = text.split(/\r?\n/);
  const segs = [];
  const lastEnd = new Map();
  let seq = 0;
  let key = null;
  let map = null;
  let range = null;
  let dur = 0;
  let total = 0;
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(l.slice(22), 10) || 0;
    else if (l.startsWith('#EXT-X-KEY:')) {
      const a = attrs(l.slice(11));
      if (a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128') key = { uri: new URL(a.URI, base).href, iv: a.IV ? hexIv(a.IV) : null };
      else throw new Error(t('h.enc', { m: a.METHOD }));
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = attrs(l.slice(11));
      const uri = new URL(a.URI, base).href;
      map = { uri, range: a.BYTERANGE ? parseRange(a.BYTERANGE, uri, lastEnd) : null };
      map.id = uri + '|' + (map.range ? map.range.join('-') : '');
    } else if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8)) || 0;
    else if (l.startsWith('#EXT-X-BYTERANGE:')) range = l.slice(17);
    else if (!l.startsWith('#')) {
      const uri = new URL(l, base).href;
      const n = seq + segs.length;
      segs.push({
        uri,
        range: range ? parseRange(range, uri, lastEnd) : null,
        key,
        iv: key ? key.iv || seqIv(n) : null,
        map,
      });
      total += dur;
      range = null;
      dur = 0;
    }
  }
  return { segs, duration: total, live: !text.includes('#EXT-X-ENDLIST') };
}

async function decrypt(data, seg, keys) {
  let k = keys.get(seg.key.uri);
  if (!k) {
    k = get(seg.key.uri).then((raw) => crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']));
    keys.set(seg.key.uri, k);
  }
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: seg.iv }, await k, data));
}

// Download one media playlist into a Blob.
async function grab(url, label, isAudio) {
  setStatus(t('h.loading_l', { label }));
  const pl = parseMedia(await get(url, { text: true }), url);
  if (!pl.segs.length) throw new Error(t('h.no_segments'));
  if (pl.live) log(t('h.live', { label }));

  const n = pl.segs.length;
  const out = new Array(n);
  const keys = new Map();
  let next = 0;
  let done = 0;
  let bytes = 0;

  async function worker() {
    while (next < n) {
      const i = next++;
      const s = pl.segs[i];
      let data = await get(s.uri, { range: s.range });
      if (s.key) data = await decrypt(data, s, keys);
      out[i] = data;
      done++;
      bytes += data.length;
      const pct = Math.round((done / n) * 100);
      $('#bar').style.width = pct + '%';
      document.title = `${pct}% – ${label}`;
      setStatus(t('h.progress', { label, done, n, size: mb(bytes) }));
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, n) }, worker));

  const parts = [];
  const inits = new Map();
  let lastMap = '';
  for (let i = 0; i < n; i++) {
    const m = pl.segs[i].map;
    if (m && m.id !== lastMap) {
      if (!inits.has(m.id)) inits.set(m.id, await get(m.uri, { range: m.range }));
      parts.push(inits.get(m.id));
      lastMap = m.id;
    }
    parts.push(out[i]);
  }

  const first = pl.segs[0];
  const fmp4 = !!first.map || /\.(m4s|mp4|m4v|m4a|cmf[va])(?:[?#]|$)/i.test(first.uri);
  let ext;
  let type;
  if (fmp4) {
    ext = isAudio ? 'm4a' : 'mp4';
    type = isAudio ? 'audio/mp4' : 'video/mp4';
  } else if (/\.aac(?:[?#]|$)/i.test(first.uri)) {
    ext = 'aac';
    type = 'audio/aac';
  } else {
    ext = 'ts';
    type = 'video/mp2t';
  }
  return { blob: new Blob(parts, { type }), ext, duration: pl.duration };
}

function save(blob, filename) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    chrome.downloads.download({ url, filename, conflictAction: job.conflictAction || 'uniquify' }).then((id) => {
      const onChanged = (d) => {
        if (d.id !== id || !d.state) return;
        if (d.state.current === 'complete' || d.state.current === 'interrupted') {
          chrome.downloads.onChanged.removeListener(onChanged);
          URL.revokeObjectURL(url);
          if (d.state.current === 'complete') resolve(id);
          else reject(new Error(t('h.interrupted')));
        }
      };
      chrome.downloads.onChanged.addListener(onChanged);
    }, (e) => {
      URL.revokeObjectURL(url);
      reject(e);
    });
  });
}

// Add the saved file to the download history (so the popup shows "saved ✓" and can open it).
async function remember(downloadId, part) {
  try {
    const [d] = await chrome.downloads.search({ id: downloadId });
    const meta = job.meta || { url: job.url, title: (job.filename || 'stream').split('/').pop() };
    await chrome.runtime.sendMessage({
      type: 'histAdd',
      entry: {
        ...meta,
        key: part ? meta.key + '#' + part : meta.key,
        title: part ? `${meta.title} (${t('h.audio')})` : meta.title,
        downloadId, file: d ? d.filename : '', status: 'complete',
        replaces: part ? undefined : job.replaces,
        private: job.private || undefined,
      },
    });
  } catch (e) {
    console.warn('unigrb: could not record download', e);
  }
}

// res: the chosen variant's "WxH" (from the master playlist), for the _720p filename suffix.
async function run(videoUrl, audioUrl, res) {
  busy = true;
  $('#start').hidden = true;
  $('#variant').disabled = true;
  try {
    const [w, h] = String(res || '').split('x').map(Number);
    const tag = w && h ? `_${Math.min(w, h)}p` : '';
    const name = (job.filename || 'stream') + tag;
    const v = await grab(videoUrl, audioUrl ? t('h.video') : t('h.stream'), false);
    setStatus(t('h.saving', { size: mb(v.blob.size) }));
    const vid = await save(v.blob, `${name}.${v.ext}`);
    await remember(vid, null);
    log(t('h.saved', { file: `${name}.${v.ext}`, size: mb(v.blob.size) }), 'ok');
    if (audioUrl) {
      $('#bar').style.width = '0';
      const a = await grab(audioUrl, t('h.audio'), true);
      const aid = await save(a.blob, `${name}.audio.${a.ext}`);
      await remember(aid, 'audio');
      log(t('h.audio_sep', { file: `${name}.audio.${a.ext}` }), 'ok');
      log(`ffmpeg -i "${name.split('/').pop()}.${v.ext}" -i "${name.split('/').pop()}.audio.${a.ext}" -c copy merged.mp4`);
    }
    if (v.ext === 'ts') log(t('h.ts_tip'));
    $('#bar').style.width = '100%';
    document.title = `${t('h.tab_done')} – unigrb`;
    setStatus(t('h.done'), 'ok');
    $('#cancel').textContent = t('h.close');
  } catch (e) {
    if (ctrl.signal.aborted) setStatus(t('h.cancelled'));
    else setStatus(t('h.failed', { err: (e && e.message) || e }), 'err');
    document.title = `${t('h.tab_failed')} – unigrb`;
    $('#cancel').textContent = t('h.close');
  } finally {
    busy = false;
    removeRule();
  }
}

async function main() {
  await I18N.init();
  await loadJob();
  if (!job.url) {
    setStatus(t('h.no_stream'), 'err');
    return;
  }
  $('#name').textContent = (job.filename || 'stream').split('/').pop();
  $('#src').textContent = job.url;
  $('#cancel').addEventListener('click', () => {
    if (busy) ctrl.abort();
    else window.close();
  });
  await addRefererRule();

  let text;
  try {
    text = await get(job.url, { text: true });
  } catch (e) {
    setStatus(t('h.load_fail', { err: e.message }), 'err');
    return;
  }
  if (!text.includes('#EXTM3U')) {
    setStatus(t('h.not_hls'), 'err');
    return;
  }

  if (!text.includes('#EXT-X-STREAM-INF')) {
    run(job.url, null);
    return;
  }

  const { variants, audio } = parseMaster(text, job.url);
  if (!variants.length) {
    setStatus(t('h.no_variants'), 'err');
    return;
  }
  variants.sort((a, b) => b.bw - a.bw);
  const sel = $('#variant');
  for (const [i, v] of variants.entries()) {
    const h = v.res.split('x')[1];
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = [h ? h + 'p' : v.res || t('h.unknown'), v.bw ? (v.bw / 1e6).toFixed(2) + ' Mbit/s' : ''].filter(Boolean).join(' · ');
    sel.append(opt);
  }
  $('#pick').hidden = false;
  $('#start').hidden = false;
  setStatus(t('h.pick'));
  $('#start').addEventListener('click', () => {
    const v = variants[Number(sel.value)];
    let audioUrl = null;
    if (v.audio) {
      const group = audio.filter((a) => a.group === v.audio);
      const pick = group.find((a) => a.def) || group[0];
      if (pick) audioUrl = pick.uri;
    }
    run(v.uri, audioUrl, v.res);
  });
}

main();
