// Zip download page: fetches the picked files and saves them as one zip, keeping the
// same folders as normal downloads (Instagram/someuser/2021-01-07_ABC_1080p.mp4).
// Files are stored uncompressed: videos and pictures are already compressed.

const $ = (s) => document.querySelector(s);
const jobId = location.hash.slice(1);
const ctrl = new AbortController();
let busy = false;

const mb = (b) => (b / 1048576).toFixed(1) + ' MB';
const setStatus = (text, cls = '') => {
  $('#status').textContent = text;
  $('#status').className = cls;
};
const log = (text, cls = '') => $('#log').append(el('div', { class: cls }, text));

// ---------- zip writer (store only) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// entries: [{ path, data: Uint8Array }] -> Blob. Plain zip (no zip64): up to 4 GB, 65535 files.
function buildZip(entries) {
  const enc = new TextEncoder();
  const { time, date } = dosDateTime(new Date());
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { path, data } of entries) {
    const name = enc.encode(path);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // utf-8 names
    local.setUint16(8, 0, true); // stored
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(local, name, data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd, name);

    offset += 30 + name.length + data.length;
    if (offset > 0xffffffff) throw new Error(t('zp.too_big'));
  }
  if (entries.length > 0xffff) throw new Error(t('zp.too_big'));
  const cdSize = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

// ---------- fetching ----------

async function fetchFile(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      if (ctrl.signal.aborted || attempt >= 1) throw e;
      await new Promise((res) => setTimeout(res, 1500)); // one retry for hiccups
    }
  }
}

// Same path twice (rare): "name (2).mp4".
function uniquePaths(files) {
  const seen = new Set();
  return files.map((f) => {
    let p = f.path;
    const dot = p.lastIndexOf('.');
    for (let n = 2; seen.has(p.toLowerCase()); n++) p = `${f.path.slice(0, dot)} (${n})${f.path.slice(dot)}`;
    seen.add(p.toLowerCase());
    return { ...f, path: p };
  });
}

function save(blob, filename, conflictAction = 'uniquify') {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    chrome.downloads.download({ url, filename, conflictAction }).then((id) => {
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

async function run(job) {
  busy = true;
  const files = uniquePaths(job.files);
  const n = files.length;
  const got = new Array(n);
  const failed = [];
  let done = 0;
  let bytes = 0;
  let next = 0;
  setStatus(t('zp.progress', { done, n, size: mb(bytes) }));
  // Three at a time: quick, but gentle with the site.
  const worker = async () => {
    while (next < n && !ctrl.signal.aborted) {
      const i = next++;
      try {
        got[i] = { path: files[i].path, data: await fetchFile(files[i].url) };
        bytes += got[i].data.length;
      } catch (e) {
        if (ctrl.signal.aborted) return;
        failed.push(files[i].path);
      }
      done++;
      $('#bar').style.width = (done / n) * 90 + '%';
      setStatus(t('zp.progress', { done, n, size: mb(bytes) }));
    }
  };
  try {
    await Promise.all([worker(), worker(), worker()]);
    if (ctrl.signal.aborted) throw new Error('cancelled');
    const entries = got.filter(Boolean);
    if (!entries.length) throw new Error(t('zp.nothing'));
    setStatus(t('zp.saving', { size: mb(bytes) }));
    const zip = buildZip(entries);
    got.length = 0;
    const downloadId = await save(zip, job.name);
    const [d] = await chrome.downloads.search({ id: downloadId });
    const sources = new Set(job.files.map((f) => f.source));
    await chrome.runtime.sendMessage({
      type: 'histAdd',
      entry: {
        key: 'zip:' + jobId, url: '', kind: 'zip', title: job.name,
        source: sources.size === 1 ? [...sources][0] : undefined,
        downloadId, file: d ? d.filename : '', status: 'complete', private: job.private || undefined,
      },
    }).catch(() => {});
    $('#bar').style.width = '100%';
    document.title = `${t('h.tab_done')} – unigrb`;
    setStatus(t('zp.done', { n: entries.length, file: job.name }), 'ok');
    if (failed.length) {
      log(t('zp.failed_some', { f: failed.length }), 'err');
      for (const p of failed) log('· ' + p);
    }
  } catch (e) {
    if (ctrl.signal.aborted) setStatus(t('h.cancelled'));
    else setStatus(t('h.failed', { err: (e && e.message) || e }), 'err');
    document.title = `${t('h.tab_failed')} – unigrb`;
  } finally {
    busy = false;
    $('#cancel').textContent = t('h.close');
    chrome.storage.session.remove('zip:' + jobId).catch(() => {});
  }
}

// ---------- one file (single: true) ----------
// For files the site only gives with its page as referrer: the background set a header
// rule for this address, which applies to this page's requests (not to downloads).

async function runSingle(job) {
  busy = true;
  const f = job.files[0];
  try {
    const r = await fetch(f.url, { signal: ctrl.signal, credentials: 'include', headers: { Accept: 'video/*,audio/*,*/*;q=0.8' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (/text\/html/i.test(r.headers.get('content-type') || '')) throw new Error(t('err.not_video'));
    const total = Number(r.headers.get('content-length')) || 0;
    const reader = r.body.getReader();
    const parts = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      bytes += value.length;
      if (total) $('#bar').style.width = Math.min(95, (bytes / total) * 95) + '%';
      setStatus(t('zp.single_progress', { size: mb(bytes), total: total ? mb(total) : '?' }));
    }
    const blob = new Blob(parts, { type: r.headers.get('content-type') || 'video/mp4' });
    parts.length = 0;
    const downloadId = await save(blob, f.path, 'uniquify');
    const [d] = await chrome.downloads.search({ id: downloadId });
    await chrome.runtime.sendMessage({
      type: 'histAdd',
      entry: { ...job.meta, downloadId, file: d ? d.filename : '', rel: f.path, status: 'complete', private: job.private || undefined },
    }).catch(() => {});
    $('#bar').style.width = '100%';
    document.title = `${t('h.tab_done')} – unigrb`;
    setStatus(t('zp.single_done', { file: f.path, size: mb(bytes) }), 'ok');
  } catch (e) {
    if (ctrl.signal.aborted) setStatus(t('h.cancelled'));
    else setStatus(t('h.failed', { err: (e && e.message) || e }), 'err');
    document.title = `${t('h.tab_failed')} – unigrb`;
  } finally {
    busy = false;
    $('#cancel').textContent = t('h.close');
    chrome.storage.session.remove('zip:' + jobId).catch(() => {});
  }
}

async function main() {
  await I18N.init();
  $('#cancel').addEventListener('click', () => {
    if (busy) ctrl.abort();
    else window.close();
  });
  window.addEventListener('beforeunload', (e) => {
    if (busy) e.preventDefault();
  });
  const job = (await chrome.storage.session.get('zip:' + jobId))['zip:' + jobId];
  if (!job || !job.files || !job.files.length) {
    setStatus(t('zp.nothing'), 'err');
    $('#cancel').textContent = t('h.close');
    return;
  }
  $('#name').textContent = job.name;
  document.title = `${job.name} – unigrb`;
  if (job.single) {
    $('#src').textContent = t('zp.single');
    runSingle(job);
    return;
  }
  $('#src').textContent = t('zp.files', { n: job.files.length });
  run(job);
}

main();
