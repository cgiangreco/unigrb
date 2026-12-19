// Preview tab: plays/shows one found item, with prev/next through the same list
// the popup shows (videos or photos, same order).

const $ = (s) => document.querySelector(s);
let tabId = null;
let key = null;
let items = [];
let group = [];
let idx = -1;
let shownKey = null;
let stripKey = null;

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  tabId = Number(p.get('tab'));
  key = p.get('key');
}

async function load() {
  const r = await chrome.runtime.sendMessage({ type: 'list', tabId }).catch(() => null);
  items = (r && r.items) || [];
}

function message(title, text) {
  $('#stage').replaceChildren(el('div', { class: 'msg' }, el('strong', {}, title), text || ''));
}

function renderStage(cur) {
  if (shownKey === cur.key) return; // don't restart playback on list refreshes
  shownKey = cur.key;
  $('#stage').classList.remove('zoomed');
  if (cur.kind === 'image') {
    const img = el('img', { src: cur.url, alt: '' });
    img.addEventListener('error', () =>
      message(t('v.img_fail'), t('v.expired')));
    img.addEventListener('load', () => markZoomable(img));
    img.addEventListener('click', (e) => toggleZoom(img, e));
    $('#stage').replaceChildren(img);
    return;
  }
  if (cur.kind === 'ytdlp') {
    // YouTube won't play in an extension page; show the thumbnail and link out.
    const big = cur.source === 'youtube' && cur.id ? `https://i.ytimg.com/vi/${cur.id}/maxresdefault.jpg` : cur.thumb;
    const img = el('img', { src: big || '', alt: '' });
    img.addEventListener('error', () => {
      if (cur.thumb && img.src !== cur.thumb) img.src = cur.thumb;
      else img.remove();
    }, { once: false });
    $('#stage').replaceChildren(el('div', { class: 'yt' },
      img,
      el('a', { class: 'button', href: cur.url, target: '_blank', rel: 'noreferrer' }, t('v.watch')),
      el('div', { class: 'msg' }, t('v.yt_note'))));
    return;
  }
  if (cur.kind === 'dash') {
    message(t('v.dash_title'), t('v.dash_text'));
    return;
  }
  if (cur.drm) {
    message(t('v.drm_title'), t('v.drm_text'));
    return;
  }
  const v = el('video', { src: cur.url, controls: true, autoplay: true, playsInline: true, poster: cur.thumb || '' });
  v.addEventListener('error', () => {
    if (cur.kind === 'hls') message(t('v.hls_title'), t('v.hls_text'));
    else message(t('v.play_fail'), t('v.expired'));
  });
  $('#stage').replaceChildren(v);
}

// ---------- photo zoom ----------

// How much the fitted photo is scaled down (1 = shown at full size already).
function fitScale(img) {
  const stage = $('#stage');
  const w = stage.clientWidth - 144;
  const h = stage.clientHeight - 24;
  return Math.min(1, w / img.naturalWidth, h / img.naturalHeight);
}

function markZoomable(img) {
  if (!$('#stage').classList.contains('zoomed')) img.classList.toggle('zoomable', fitScale(img) < 0.98);
}

function toggleZoom(img, e) {
  const stage = $('#stage');
  if (stage.classList.contains('zoomed')) {
    stage.classList.remove('zoomed');
    markZoomable(img);
    return;
  }
  if (!img.classList.contains('zoomable')) return;
  // Where in the photo was clicked (0..1), accounting for the letterboxing of object-fit: contain.
  const r = img.getBoundingClientRect();
  const k = fitScale(img);
  const shownW = img.naturalWidth * k;
  const shownH = img.naturalHeight * k;
  const fx = Math.min(1, Math.max(0, (e.clientX - r.left - (r.width - shownW) / 2) / shownW));
  const fy = Math.min(1, Math.max(0, (e.clientY - r.top - (r.height - shownH) / 2) / shownH));
  img.classList.remove('zoomable');
  stage.classList.add('zoomed');
  // Keep the clicked spot under the mouse.
  stage.scrollLeft = fx * img.offsetWidth - (e.clientX - stage.getBoundingClientRect().left);
  stage.scrollTop = fy * img.offsetHeight - (e.clientY - stage.getBoundingClientRect().top);
}

window.addEventListener('resize', () => {
  const img = $('#stage > img');
  if (img && img.complete) markZoomable(img);
});

function renderInfo(cur) {
  const d = describe(cur);
  $('#counter').textContent = `${idx + 1} / ${group.length}`;
  $('#title').textContent = d.title;
  $('#sub').textContent = [d.sub, d.meta].filter(Boolean).join('  ·  ');
  document.title = `${d.title} – unigrb`;
  $('#open').href = cur.url;
  $('#prev').disabled = idx <= 0;
  $('#next').disabled = idx >= group.length - 1;
  const dl = $('#download');
  const blocked = blockedReason(cur);
  dl.disabled = !!blocked;
  dl.className = 'primary';
  dl.textContent = blocked || (cur.kind === 'hls' ? t('act.download_stream')
    : cur.kind === 'ytdlp' && !helperOk ? t('act.copy_cmd') : t('act.download'));
  dl.title = cur.kind === 'ytdlp' && !helperOk ? t('tip.copy_cmd') : t('v.download_tip');
}

function renderStrip() {
  const strip = $('#strip');
  strip.replaceChildren(...group.map((i, n) => {
    const tile = thumbFor(i, 'tile' + (n === idx ? ' active' : '') + (i.onScreen ? ' on-screen' : ''));
    tile.title = describe(i).title;
    tile.addEventListener('click', () => go(n));
    return tile;
  }));
  // Only scroll when the current item changes, so manual strip scrolling isn't undone by refreshes.
  const active = strip.children[idx];
  if (active && stripKey !== key) active.scrollIntoView({ inline: 'center', block: 'nearest' });
  stripKey = key;
}

function show() {
  const cur = items.find((i) => i.key === key);
  if (!cur) {
    group = [];
    $('#strip').replaceChildren();
    $('#counter').textContent = '';
    $('#title').textContent = t('v.nothing');
    $('#sub').textContent = '';
    $('#download').disabled = true;
    shownKey = null;
    message(t('v.gone_title'), t('v.gone_text'));
    return;
  }
  group = items.filter((i) => isVideo(i) === isVideo(cur));
  idx = group.indexOf(cur);
  renderStage(cur);
  renderInfo(cur);
  renderStrip();
}

function go(n) {
  if (n < 0 || n >= group.length || n === idx) return;
  key = group[n].key;
  history.replaceState(null, '', '#' + new URLSearchParams({ tab: tabId, key }));
  show();
}

let helperOk = true;

async function download() {
  const cur = group[idx];
  if (!cur || $('#download').disabled) return;
  const b = $('#download');
  if (cur.kind === 'ytdlp' && !helperOk) {
    // No helper: copy the yt-dlp command instead.
    const { ytQuality } = await chrome.storage.local.get('ytQuality');
    await navigator.clipboard.writeText(ytdlpCommand(cur.url, ytQuality));
    b.textContent = t('act.copied');
    b.title = t('popup.cmd_copied');
    return;
  }
  b.disabled = true;
  b.textContent = '…';
  const r = await chrome.runtime.sendMessage({ type: 'download', tabId, key: cur.key }).catch((e) => ({ error: String(e) }));
  if (group[idx] !== cur) return; // moved on meanwhile
  b.disabled = false;
  if (r && r.error) {
    b.textContent = t('act.failed');
    b.className = 'fail';
    b.title = tErr(r.error);
  } else {
    b.textContent = r && r.opened ? t('act.opened') : r && r.job ? t('act.started') : t('act.saved');
    b.className = 'done';
  }
}

async function main() {
  await I18N.init();
  helperOk = (await chrome.runtime.sendMessage({ type: 'helperStatus' }).catch(() => ({ ok: true }))).ok !== false;
  readHash();
  $('#prev').addEventListener('click', () => go(idx - 1));
  $('#next').addEventListener('click', () => go(idx + 1));
  $('#download').addEventListener('click', download);
  $('#copy').addEventListener('click', async () => {
    if (!group[idx]) return;
    await navigator.clipboard.writeText(group[idx].url);
    $('#copy').textContent = t('act.copied');
    setTimeout(() => ($('#copy').textContent = t('act.copy_url')), 1200);
  });

  // Arrow keys switch items (instead of seeking), space plays/pauses, D downloads.
  window.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const v = $('#stage video');
    const zoomed = $('#stage').classList.contains('zoomed');
    // While zoomed, arrows and the wheel scroll the photo; Esc or a click fits it again.
    if (zoomed && e.key.startsWith('Arrow')) return;
    if (e.key === 'Escape' && zoomed) {
      $('#stage').classList.remove('zoomed');
      const img = $('#stage > img');
      if (img) markZoomable(img);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') go(idx - 1);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') go(idx + 1);
    else if (e.key === ' ' && v) v.paused ? v.play() : v.pause();
    else if (e.key === 'd' || e.key === 'D') download();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // The popup reuses this tab by changing the hash.
  window.addEventListener('hashchange', async () => {
    readHash();
    await load();
    show();
  });

  // Keep the list fresh (new finds, on-screen markers) without restarting playback.
  chrome.storage.session.onChanged.addListener(async (changes) => {
    if (!changes['tab:' + tabId]) return;
    await load();
    show();
  });

  await load();
  show();
}

main();
