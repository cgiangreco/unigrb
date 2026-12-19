const $ = (s) => document.querySelector(s);
let tabId = null;
let items = [];
let filter = 'video';
const status = new Map(); // key -> { text, cls, title }
const QUALITY_LABELS = {
  best: 'best', 2160: '4k', 1440: '1440p', 1080: '1080p', 720: '720p', 480: '480p', 360: '360p', mp3: 'mp3', m4a: 'm4a',
};
let ytQuality = 'best';

function send(msg) {
  return chrome.runtime.sendMessage({ tabId, ...msg });
}

function buttonFor(i) {
  const st = status.get(i.key);
  let label = 'download';
  let disabled = false;
  let tip = i.filename;
  if (i.kind === 'hls') {
    label = 'download…';
    tip = 'opens a tab that fetches and joins the stream segments';
  }
  if (i.kind === 'dash') {
    label = 'dash';
    disabled = true;
    tip = 'dash streams are not supported; copy the url for yt-dlp / ffmpeg';
  }
  if (i.drm) {
    label = 'drm';
    disabled = true;
    tip = 'this stream is encrypted with drm and cannot be downloaded';
  }
  const b = el('button', {
    class: 'dl' + (st ? ' ' + st.cls : ''),
    textContent: st ? st.text : label,
    title: st && st.title ? st.title : tip,
    disabled: disabled || (st && st.cls === 'busy'),
    onclick: () => downloadOne(i),
  });
  return b;
}

// yt-dlp items: quality picker + Download, or live progress of the running job.
function ytdlpActions(i) {
  const j = i.job;
  if (j && j.status === 'running') {
    const pct = typeof j.percent === 'number' ? Math.floor(j.percent) + '%' : '';
    const text = j.stage === 'processing' ? 'merging…' : j.stage === 'downloading' ? pct : 'starting…';
    return [
      el('span', { class: 'prog', title: [j.speed, j.eta && 'ETA ' + j.eta].filter(Boolean).join(' · ') || j.stage },
        el('span', { class: 'prog-fill', style: `width:${j.percent || 0}%` }), el('span', { class: 'prog-text' }, text)),
      el('button', { textContent: '✕', title: 'cancel', onclick: () => send({ type: 'cancelJob', job: j.id }) }),
    ];
  }
  const select = el('select', { class: 'quality', title: 'quality' },
    Object.entries(QUALITY_LABELS).map(([v, l]) => el('option', { value: v, textContent: l, selected: v === ytQuality })));
  select.addEventListener('change', () => {
    ytQuality = select.value;
    chrome.storage.local.set({ ytQuality });
  });
  select.addEventListener('blur', () => render());
  let label = 'download';
  let cls = 'dl';
  let tip = 'download with yt-dlp into downloads/' + (i.source === 'youtube' ? 'YouTube' : 'yt-dlp');
  if (j && j.status === 'done') {
    label = 'saved ✓';
    cls += ' done';
    tip = (j.file || '') + '\nclick to download again';
  } else if (j && (j.status === 'error' || j.status === 'unknown')) {
    label = j.status === 'error' ? 'retry' : 'download';
    cls += j.status === 'error' ? ' fail' : '';
    tip = j.error || j.stage || '';
  } else if (j && j.status === 'cancelled') {
    label = 'download';
  }
  const out = [
    select,
    el('button', {
      class: cls, textContent: label, title: tip,
      onclick: async () => {
        const r = await send({ type: 'download', key: i.key, quality: select.value }).catch((e) => ({ error: String(e) }));
        if (r && r.error) $('#status').textContent = r.error;
      },
    }),
  ];
  if (j && j.status === 'done') {
    out.push(el('button', { textContent: '📂', title: 'show in folder', onclick: () => send({ type: 'reveal', job: j.id }) }));
  }
  return out;
}

function render() {
  // Don't rebuild the list under an open quality dropdown; it re-renders on blur.
  if (document.activeElement && document.activeElement.tagName === 'SELECT') return;
  const videos = items.filter(isVideo);
  const images = items.filter((i) => !isVideo(i));
  $('#tab-video .n').textContent = videos.length;
  $('#tab-image .n').textContent = images.length;
  $('#tab-image').hidden = images.length === 0;
  if (!images.length && filter === 'image') filter = 'video';
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.filter === filter);

  const shown = filter === 'video' ? videos : images;
  const direct = shown.filter((i) => i.kind === 'video' || i.kind === 'image');
  $('#all').disabled = direct.length === 0;
  $('#all').textContent = direct.length ? `download all (${direct.length})` : 'download all';
  $('#empty').hidden = items.length !== 0;

  const list = $('#list');
  list.replaceChildren(
    ...shown.map((i) => {
      const d = describe(i);
      const thumb = thumbFor(i);
      thumb.classList.add('clickable');
      thumb.title = 'preview';
      thumb.append(el('span', { class: 'play' }, i.kind === 'image' ? '⤢' : '▶'));
      thumb.addEventListener('click', () => openViewer(i));
      return el('li', { class: 'item' + (i.onScreen ? ' on-screen' : '') },
        thumb,
        el('div', { class: 'info' },
          el('div', { class: 'title clickable', title: d.title, onclick: () => openViewer(i) },
            i.onScreen ? el('span', { class: 'dot', title: 'on screen now' }) : null, d.title),
          d.sub ? el('div', { class: 'sub', title: d.sub }, d.sub) : null,
          el('div', { class: 'meta' },
            el('span', { class: 'badge' }, i.source === 'network' ? kindLabel(i) : i.source || 'page'),
            d.meta),
        ),
        el('div', { class: 'actions' },
          i.kind === 'ytdlp' ? ytdlpActions(i) : buttonFor(i),
          el('button', {
            class: 'copy', textContent: '⧉', title: 'copy url',
            onclick: async (e) => {
              await navigator.clipboard.writeText(i.url);
              e.target.textContent = '✓';
              setTimeout(() => (e.target.textContent = '⧉'), 1000);
            },
          }),
        ),
      );
    }),
  );
}

// Open the preview tab, or reuse the one that is already open.
async function openViewer(i) {
  const url = chrome.runtime.getURL('viewer.html') + '#' + new URLSearchParams({ tab: tabId, key: i.key });
  try {
    const [ctx] = await chrome.runtime.getContexts({ contextTypes: ['TAB'] })
      .then((all) => all.filter((c) => c.documentUrl && c.documentUrl.includes('/viewer.html')));
    if (ctx) {
      await chrome.tabs.update(ctx.tabId, { url, active: true });
      await chrome.windows.update(ctx.windowId, { focused: true });
      window.close();
      return;
    }
  } catch {
    /* fall through */
  }
  await chrome.tabs.create({ url });
  window.close();
}

async function downloadOne(i) {
  status.set(i.key, { text: '…', cls: 'busy' });
  render();
  const r = await send({ type: 'download', key: i.key }).catch((e) => ({ error: String(e) }));
  if (r && r.error) status.set(i.key, { text: 'failed', cls: 'fail', title: r.error });
  else status.set(i.key, { text: r && r.opened ? 'opened ↗' : 'saved ✓', cls: 'done' });
  render();
}

async function load() {
  const r = await send({ type: 'list' }).catch(() => null);
  items = (r && r.items) || [];
  render();
}

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab ? tab.id : -1;

  for (const t of document.querySelectorAll('.tab')) {
    t.addEventListener('click', () => {
      filter = t.dataset.filter;
      render();
    });
  }

  $('#clear').addEventListener('click', async () => {
    await send({ type: 'clear' });
    status.clear();
    load();
  });

  $('#all').addEventListener('click', async () => {
    const want = items.filter((i) => (filter === 'video' ? isVideo(i) : !isVideo(i)))
      .filter((i) => i.kind === 'video' || i.kind === 'image');
    $('#all').disabled = true;
    $('#status').textContent = `starting ${want.length} downloads…`;
    const r = await send({ type: 'downloadMany', keys: want.map((i) => i.key) }).catch((e) => ({ error: String(e) }));
    if (r.error) $('#status').textContent = 'error: ' + r.error;
    else {
      for (const i of want) status.set(i.key, { text: 'saved ✓', cls: 'done' });
      $('#status').textContent = `started ${r.started} downloads` + (r.errors.length ? `, ${r.errors.length} failed (${r.errors[0]})` : '.');
    }
    render();
  });

  // Live updates while the popup is open.
  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes['tab:' + tabId] || changes.jobs) load();
  });
  ytQuality = (await chrome.storage.local.get('ytQuality')).ytQuality || 'best';

  // Firefox lets users switch off "access all websites"; without it nothing is found.
  const ALL = { origins: ['<all_urls>'] };
  if (chrome.permissions && !(await chrome.permissions.contains(ALL).catch(() => true))) {
    $('#perm').hidden = false;
    $('#grant').addEventListener('click', () => {
      // Must be called straight from the click, with no await before it.
      chrome.permissions.request(ALL).then((ok) => {
        if (ok) {
          $('#perm').hidden = true;
          $('#status').textContent = 'thanks! reload the page you want to grab from.';
        }
      });
    });
  }

  $('#page').addEventListener('click', async () => {
    $('#page').disabled = true;
    $('#status').textContent = 'sending this page to yt-dlp…';
    const r = await send({ type: 'ytdlpPage', quality: ytQuality }).catch((e) => ({ error: String(e) }));
    $('#status').textContent = r && r.error ? r.error : 'downloading with yt-dlp, progress shows in the list.';
    $('#page').disabled = false;
    filter = 'video';
    load();
  });

  if (tab && /instagram\.com|threads\.(net|com)/.test(tab.url || '')) {
    $('#status').textContent = 'instagram links expire after a while, so download soon after they show up. reload the page if a download fails.';
  }
  load();
}

main();
