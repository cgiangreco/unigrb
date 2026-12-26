const $ = (s) => document.querySelector(s);
let tabId = null;
let items = [];
let filter = 'video';
// Short-lived per-item states the history doesn't cover yet: key -> { text, cls, title }
// cls: 'busy' (request in flight), 'fail' (start failed), 'opened' (stream tab opened), 'missing' (file gone)
const status = new Map();
const QUALITIES = ['best', '2160', '1440', '1080', '720', '480', '360', 'mp3', 'm4a'];
let ytQuality = 'best';
let helperOk = true;
// "full video" / a part: key -> { start, end } as typed, while the part fields are open.
// Kept per tab for the browser session, so the times are still set when the popup
// opens again (e.g. after closing it while the part downloads).
const parts = new Map();
function saveParts() {
  chrome.storage.session.set({ ['parts:' + tabId]: Object.fromEntries([...parts].slice(-100)) }).catch(() => {});
}
let exactCuts = false; // setting "cutting parts"
// Select mode: checkboxes on the items, "download all" becomes "download n selected".
let selecting = false;
let showWebPages = false; // the folded group of entries that only give a web page
const selected = new Set();
let lastPicked = null; // for shift-click ranges // false: yt-dlp items get "copy command" instead of downloading here
// While a quality dropdown is open, list refreshes wait (rebuilding would close it).
let selectOpen = false;
let renderPending = false;

function qualityLabel(q) {
  return q === 'best' ? t('q.best') : q === '2160' ? '4k' : /^\d+$/.test(q) ? q + 'p' : q;
}

function send(msg) {
  return chrome.runtime.sendMessage({ tabId, ...msg });
}

function setStatus(text) {
  $('#status').textContent = text;
}

// ---------- actions per item ----------

function qualitySelect() {
  const select = el('select', { class: 'quality', title: t('q.label') },
    QUALITIES.map((v) => el('option', { value: v, textContent: qualityLabel(v), selected: v === ytQuality })));
  select.addEventListener('mousedown', () => (selectOpen = true));
  select.addEventListener('keydown', () => (selectOpen = true));
  select.addEventListener('change', () => {
    ytQuality = select.value;
    chrome.storage.local.set({ ytQuality });
    selectOpen = false;
    render(); // right away, so the ↻ tooltip shows the new quality
  });
  // Closed without picking: catch up on refreshes we held back, but not in the
  // middle of a click on another button (rebuilding then would swallow it).
  select.addEventListener('blur', () => {
    selectOpen = false;
    if (renderPending) setTimeout(render, 400);
  });
  return select;
}

async function start(i, select, extra = {}) {
  const section = sectionOf(i);
  if (section === false) {
    status.set(i.key, { text: t('act.failed'), cls: 'fail', title: t('err.section_invalid') });
    render();
    return;
  }
  if (section) extra = { ...extra, section };
  status.set(i.key, { text: '…', cls: 'busy' });
  render();
  const r = await send({ type: 'download', key: i.key, quality: select ? select.value : undefined, ...extra })
    .catch((e) => ({ error: String(e) }));
  if (r && r.error) status.set(i.key, { text: t('act.failed'), cls: 'fail', title: tErr(r.error) });
  else if (r && r.opened) status.set(i.key, { text: t('act.opened'), cls: 'opened' });
  else status.delete(i.key); // the history entry takes over from here
  render();
}

// "1080p" from a saved file name like "..._1080p.mp4" or "..._1080p (2).mp4".
function resOfFile(file) {
  const m = /_(\d{3,4}p|hd|sd)(?: \(\d+\))?\.\w+$/i.exec(String(file || ''));
  return m ? m[1].toLowerCase() : '';
}

// ↻ on a saved item: replace the old file or keep both. Asks unless a default is set.
async function redownload(i, select, h) {
  const { redownload: pref = 'ask' } = await chrome.storage.local.get('redownload');
  const go = (conflict) => start(i, select, { conflict, replaces: conflict === 'replace' ? h.id : undefined });
  if (pref === 'replace' || pref === 'keep') return go(pref);
  askConflict(resOfFile(h.file), (choice, remember) => {
    if (remember) chrome.storage.local.set({ redownload: choice });
    go(choice);
  });
}

function askConflict(res, done) {
  askChoice(res ? t('d.title', { res }) : t('d.title_file'),
    [{ value: 'keep', label: t('d.keep') }, { value: 'replace', label: t('d.replace'), primary: true }], done);
}

// Small dialog with a "remember my decision" box. choices: [{ value, label, primary }]
function askChoice(title, choices, done) {
  const close = () => {
    overlay.remove();
    document.body.style.minHeight = '';
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  const remember = el('input', { type: 'checkbox', id: 'remember' });
  const buttons = choices.map((c) => el('button', { class: c.primary ? 'primary' : '', textContent: c.label, onclick: () => {
    close();
    done(c.value, remember.checked);
  } }));
  const overlay = el('div', { class: 'overlay', onclick: (e) => e.target === overlay && close() },
    el('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true' },
      el('div', { class: 'dialog-title' }, title),
      el('label', { class: 'remember' }, remember, el('span', {}, t('d.remember'))),
      el('div', { class: 'dialog-note' }, t('d.hint')),
      el('div', { class: 'dialog-buttons' },
        el('button', { class: 'ghost', textContent: t('act.cancel'), onclick: close }),
        el('div', { class: 'spacer' }),
        buttons,
      ),
    ),
  );
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
  // The popup is only as tall as its content; a short list would cut the dialog off.
  document.body.style.minHeight = overlay.firstChild.offsetHeight + 56 + 'px';
  (buttons.find((b) => b.classList.contains('primary')) || buttons[0]).focus();
}

// Several files: one zip, or one by one (asks unless a default is set in settings).
async function downloadSeveral(keys, picked) {
  const files = items.filter((i) => keys.includes(i.key) && (i.kind === 'video' || i.kind === 'image'));
  const { multi: pref = 'ask' } = await chrome.storage.local.get('multi');
  const go = (mode) => (mode === 'zip' ? asZip(keys, files, picked) : oneByOne(keys, picked));
  if (files.length < 2 || pref === 'separate') return go('separate');
  if (pref === 'zip') return go('zip');
  askChoice(t('z.title', { n: files.length }),
    [{ value: 'separate', label: t('z.separate') }, { value: 'zip', label: t('z.zip'), primary: true }],
    (mode, remember) => {
      if (remember) chrome.storage.local.set({ multi: mode });
      go(mode);
    });
}

async function oneByOne(keys, picked) {
  $('#all').disabled = true;
  setStatus(t('popup.starting_n', { n: keys.length }));
  const r = await send({ type: 'downloadMany', keys, selected: picked, quality: ytQuality }).catch((e) => ({ error: String(e) }));
  if (r.error) setStatus(t('popup.error', { err: tErr(r.error) }));
  else if (r.errors.length) setStatus(t('popup.failed_n', { n: r.started, f: r.errors.length, err: tErr(r.errors[0]) }));
  else setStatus(t('popup.started_n', { n: r.started }));
  if (picked) setSelecting(false);
  load();
}

// Files go into the zip; picked streams / yt-dlp items still download on their own.
async function asZip(keys, files, picked) {
  $('#all').disabled = true;
  const fileKeys = new Set(files.map((i) => i.key));
  const rest = keys.filter((k) => !fileKeys.has(k));
  if (rest.length) await send({ type: 'downloadMany', keys: rest, selected: true, quality: ytQuality }).catch(() => {});
  if (picked) setSelecting(false);
  const r = await send({ type: 'zipMany', keys: [...fileKeys] }).catch((e) => ({ error: String(e) }));
  if (r && r.error) setStatus(t('popup.error', { err: tErr(r.error) }));
  else window.close(); // the zip tab shows the progress
}

// "saved ✓" opens the file. Called straight from the click (user gesture).
function openSaved(i, h) {
  openHistoryEntry(h).then((ok) => {
    if (!ok) {
      status.set(i.key, { cls: 'missing' });
      render();
    }
  });
}

function actionsFor(i) {
  const out = [];
  // "saved" only when that download was this same part (or both the whole video).
  const h = i.hist && sameSection(i.hist.section, sectionOf(i)) ? i.hist : null;
  const j = i.job;
  const st = status.get(i.key);
  const isYt = i.kind === 'ytdlp';

  // yt-dlp job in progress (YouTube, or a stream handed to yt-dlp): progress + cancel.
  if (j && j.status === 'running') {
    // A part to the end has no percentage: how far it got (0:42) instead.
    const pct = j.done != null && !j.percent ? fmtTime(j.done) : typeof j.percent === 'number' ? Math.floor(j.percent) + '%' : '';
    const text = j.stage === 'processing' ? t('act.merging') : j.stage === 'downloading' ? pct
      : j.stage === 'queued' ? t('act.queued') : t('act.starting');
    out.push(
      el('span', { class: 'prog', title: [j.speed, j.eta && 'eta ' + j.eta].filter(Boolean).join(' · ') },
        el('span', { class: 'prog-fill', style: `width:${j.percent || 0}%` }), el('span', { class: 'prog-text' }, text)),
      iconButton('x', t('act.cancel'), () => send({ type: 'cancelJob', job: j.id })),
    );
    return out;
  }

  const select = isYt ? qualitySelect() : null;
  if (select) out.push(select);

  // No helper: copy a yt-dlp command instead (works on any system with yt-dlp).
  if (isYt && !helperOk) {
    const b = el('button', { class: 'dl', textContent: t('act.copy_cmd'), title: t('tip.copy_cmd'), onclick: () => {
      const section = sectionOf(i);
      if (section === false) return setStatus(t('err.section_invalid'));
      copyCommand(i.url, select.value, i.referer, b, section && { ...section, exact: exactCuts });
    } });
    out.push(b);
    return out;
  }

  const blocked = blockedReason(i);
  if (blocked) {
    out.push(el('button', { class: 'dl', textContent: blocked, disabled: true, title: blocked === 'drm' ? t('tip.drm') : t('tip.dash') }));
    return out;
  }

  // ask: the old file is still there, so offer replace / keep both.
  const again = (ask) => iconButton('refresh',
    isYt ? t('act.redownload_q', { q: qualityLabel(select.value) }) : t('act.redownload'),
    () => (ask ? redownload(i, select, h) : start(i, select)));

  // Browser download still being written to disk.
  if (h && h.status === 'running' && h.method === 'browser' && (!st || st.cls !== 'busy')) {
    out.push(el('button', { class: 'dl', textContent: t('act.saving'), disabled: true }));
    return out;
  }

  // Saved: the button opens the file; folder + download-again next to it.
  if (h && h.status === 'complete' && (!st || st.cls === 'opened')) {
    out.push(
      el('button', { class: 'dl done', textContent: t('act.saved'), title: t('act.open'), onclick: () => openSaved(i, h) }),
      iconButton('folder', t('act.show_folder'), () => showHistoryEntry(h)),
      again(true),
    );
    return out;
  }

  if (st && st.cls === 'missing') {
    out.push(
      el('button', { class: 'dl fail', textContent: t('act.file_missing'), title: t('act.file_missing_tip'), onclick: () => start(i, select) }),
      again(),
    );
    return out;
  }

  // Not downloaded yet (or failed): the download button.
  // Streams: with the helper yt-dlp gets them (no tab), otherwise the stream tab opens.
  const streamTab = i.kind === 'hls' && !helperOk;
  let label = streamTab ? t('act.download_stream') : t('act.download');
  let tip = streamTab ? t('tip.hls') : i.kind === 'hls' ? t('tip.ytdlp', { folder: 'Streams' })
    : isYt ? t('tip.ytdlp', { folder: i.source === 'youtube' ? 'YouTube' : 'yt-dlp' }) : i.filename;
  let cls = 'dl';
  if (st) {
    label = st.text || label;
    cls += ' ' + st.cls;
    if (st.title) tip = st.title;
  } else if (h && (h.status === 'error' || h.status === 'cancelled')) {
    label = h.status === 'error' ? t('act.retry') : label;
    cls += h.status === 'error' ? ' fail' : '';
    tip = h.error ? tErr(h.error) : tip;
  } else if (isYt && j && j.status === 'unknown') {
    tip = tErr(j.stage);
  }
  out.push(el('button', { class: cls, textContent: label, title: tip, disabled: !!(st && st.cls === 'busy'), onclick: () => start(i, select) }));
  return out;
}

// ---------- only a part of the video ----------

// Videos yt-dlp can cut: yt-dlp items (without the helper, in the copied command), and
// with the helper also files and streams.
function canPart(i) {
  if (i.webPage || blockedReason(i)) return false;
  return i.kind === 'ytdlp' || ((i.kind === 'video' || i.kind === 'hls') && helperOk);
}

// undefined: the whole video; { start, end } (seconds, end null = to the end); false: not valid.
function sectionOf(i) {
  const p = parts.get(i.key);
  if (!p || !canPart(i)) return undefined;
  const start = parseTime(p.start);
  const end = parseTime(p.end);
  if (Number.isNaN(start) || Number.isNaN(end)) return false;
  const s = start || 0;
  if (end != null && end <= s) return false;
  if (i.duration && s >= i.duration) return false;
  const e = end == null || (i.duration && end >= i.duration) ? null : end; // the length = to the end
  if (s === 0 && e == null) return undefined;
  return { start: s, end: e };
}

function sameSection(a, b) {
  if (!a || !b) return !a && !b;
  return a.start === b.start && (a.end ?? null) === (b.end ?? null);
}

// "✂ full video"; clicked, two fields for start and end; ✂ again goes back to the whole video.
// The fields behave like number fields, in m:ss: ▲▼ (held: repeats), ↑/↓ ±1 s,
// Shift ±10 s, PageUp/PageDown ±1 min. Prefilled with 0:00 and the video's length.
function partRow(i) {
  if (!canPart(i)) return null;
  const p = parts.get(i.key);
  if (!p) {
    return el('div', { class: 'part' },
      el('button', { class: 'part-toggle', title: t('item.part_tip'), onclick: () => {
        parts.set(i.key, { start: '0:00', end: i.duration ? fmtTime(i.duration) : '', endTouched: false });
        saveParts();
        render();
        const f = document.querySelector(`.part-fields[data-key="${CSS.escape(i.key)}"] input`);
        if (f) {
          f.focus();
          f.select();
        }
      } }, icon('scissors', 12), el('span', {}, t('item.full'))));
  }
  // Until the end is changed by hand it follows the length (which can arrive, or get
  // more exact, after the fields opened).
  if (!p.endTouched && i.duration) p.end = fmtTime(i.duration);
  // As wide as the longest time ("3:18:54" or "12:34"), so the row stays one line.
  const width = i.duration >= 3600 ? '7.6ch' : '5.4ch';

  const field = (which, placeholder) => {
    const input = el('input', { type: 'text', inputmode: 'decimal', class: 'part-time', value: p[which], placeholder,
      title: t(which === 'start' ? 'item.part_start' : 'item.part_end') + (which === 'end' && i.duration ? ' · ' + fmtTime(i.duration) : ''),
      spellcheck: false, autocomplete: 'off', style: `width:${width}` });
    input.setAttribute('aria-label', input.title);
    const changed = () => {
      p[which] = input.value;
      if (which === 'end') p.endTouched = true;
      saveParts();
      input.closest('.part-fields').classList.toggle('bad', sectionOf(i) === false);
      // The list waits while typing; this row's buttons follow right away ("saved" for
      // another part turns back into "download").
      const actions = input.closest('.item') && input.closest('.item').querySelector('.actions');
      const cur = items.find((x) => x.key === i.key) || i;
      if (actions) actions.replaceChildren(...actionsFor(cur), copyButton(cur));
    };
    const step = (by) => {
      let v = parseTime(input.value);
      if (v == null || Number.isNaN(v)) v = which === 'end' ? (i.duration || parseTime(p.start) || 0) : 0;
      v = Math.max(0, v + by);
      if (i.duration) v = Math.min(v, i.duration);
      input.value = fmtTime(v);
      changed();
    };
    // While typing, list refreshes wait (rebuilding would lose the focus).
    input.addEventListener('focus', () => (selectOpen = true));
    input.addEventListener('blur', () => {
      selectOpen = false;
      setTimeout(render, renderPending ? 400 : 0);
    });
    input.addEventListener('input', changed);
    input.addEventListener('keydown', (e) => {
      const by = { ArrowUp: 1, ArrowDown: -1, PageUp: 60, PageDown: -60 }[e.key];
      if (by) {
        e.preventDefault();
        step(e.shiftKey && Math.abs(by) === 1 ? by * 10 : by);
      } else if (e.key === 'Enter') {
        input.blur();
        start(i, null);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        parts.delete(i.key);
        saveParts();
        input.blur();
      }
    });
    // ▲▼ like a number field's; held down they repeat. They keep the focus in the field.
    const spin = (by, label) => {
      const btn = el('button', { class: 'spin', tabindex: -1, 'aria-hidden': 'true' }, label);
      let timer = 0;
      const stop = () => clearTimeout(timer);
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        if (document.activeElement !== input) input.focus();
        step(e.shiftKey ? by * 10 : by);
        const again = (delay) => (timer = setTimeout(() => {
          step(by);
          again(60);
        }, delay));
        again(400);
      });
      btn.addEventListener('mouseup', stop);
      btn.addEventListener('mouseleave', stop);
      return btn;
    };
    return el('span', { class: 'part-num' }, input, el('span', { class: 'spins' }, spin(1, '▴'), spin(-1, '▾')));
  };
  const back = el('button', { class: 'part-toggle on', title: t('item.part_back'), onclick: () => {
    parts.delete(i.key);
    saveParts();
    render();
  } }, icon('scissors', 12));
  return el('div', { class: 'part' },
    el('div', { class: 'part-fields' + (sectionOf(i) === false ? ' bad' : ''), 'data-key': i.key },
      back,
      field('start', '0:00'),
      el('span', { class: 'part-dash' }, '–'),
      field('end', t('item.part_end_ph'))));
}

// 754 -> "12:34", 3723 -> "1:02:03", 7.5 -> "0:07.5" (tenths kept, as typed)
function fmtTime(v) {
  const tenths = Math.round(v * 10);
  const total = Math.floor(tenths / 10);
  const frac = tenths % 10;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0') + (frac ? '.' + frac : '');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// ---------- list ----------

// Items that can be part of a multi-download.
function selectable(i) {
  if (blockedReason(i) || i.webPage) return false;
  return i.kind === 'video' || i.kind === 'image' || i.kind === 'hls' || (i.kind === 'ytdlp' && helperOk);
}

function pick(i, shown, e) {
  const on = !selected.has(i.key);
  let keys = [i.key];
  if (e.shiftKey && lastPicked) {
    const a = shown.findIndex((x) => x.key === lastPicked);
    const b = shown.findIndex((x) => x.key === i.key);
    if (a >= 0 && b >= 0) keys = shown.slice(Math.min(a, b), Math.max(a, b) + 1).filter(selectable).map((x) => x.key);
  }
  for (const k of keys) on ? selected.add(k) : selected.delete(k);
  lastPicked = i.key;
  render();
}

function setSelecting(on) {
  selecting = on;
  selected.clear();
  lastPicked = null;
  render();
}

function render() {
  if (selectOpen) {
    renderPending = true;
    return;
  }
  renderPending = false;
  const videos = items.filter(isVideo);
  const images = items.filter((i) => !isVideo(i));
  $('#tab-video .n').textContent = videos.filter((i) => !i.webPage).length;
  $('#tab-image .n').textContent = images.filter((i) => !i.webPage).length;
  $('#tab-image').hidden = images.length === 0;
  if (!images.length && filter === 'image') filter = 'video';
  for (const tb of document.querySelectorAll('.tab')) tb.classList.toggle('active', tb.dataset.filter === filter);

  const all = filter === 'video' ? videos : images;
  // Entries that only give a web page go last, folded away unless opened.
  const webPages = all.filter((i) => i.webPage);
  const shown = [...all.filter((i) => !i.webPage), ...(showWebPages ? webPages : [])];
  for (const k of [...selected]) if (!items.some((i) => i.key === k && selectable(i))) selected.delete(k);
  const pickable = shown.filter(selectable);
  if (selecting) {
    $('#all').disabled = selected.size === 0;
    $('#all').textContent = selected.size ? t('popup.download_selected', { n: selected.size }) : t('popup.select_some');
    const allOn = pickable.length > 0 && pickable.every((i) => selected.has(i.key));
    $('#select-all').hidden = pickable.length === 0;
    $('#select-all').textContent = allOn ? t('popup.select_none') : t('popup.select_all');
  } else {
    // Same items as "select → all": files, streams and (with the helper) yt-dlp items.
    $('#all').disabled = pickable.length === 0;
    $('#all').textContent = pickable.length ? t('popup.download_all_n', { n: pickable.length }) : t('popup.download_all');
    $('#select-all').hidden = true;
  }
  const toggle = $('#select-toggle');
  if (toggle) {
    toggle.classList.toggle('active', selecting);
    toggle.hidden = items.length === 0 && !selecting;
  }
  $('#list').classList.toggle('selecting', selecting);
  $('#empty').hidden = items.length !== 0;

  $('#list').replaceChildren(
    ...shown.map((i) => {
      const d = describe(i);
      const thumb = thumbOf(i);
      const can = selectable(i);
      const box = selecting
        ? el('input', { type: 'checkbox', class: 'pick', checked: selected.has(i.key), disabled: !can,
          title: can ? '' : t('popup.not_selectable'), onclick: (e) => pick(i, shown, e) })
        : null;
      // Select mode: a click anywhere on the row ticks it, except on buttons, links,
      // the checkbox itself and the thumbnail (preview).
      const onRow = (e) => {
        if (!selecting || !can || e.target.closest('button, a, select, input, label, .clickable')) return;
        pick(i, shown, e);
      };
      return el('li', { class: 'item' + (i.onScreen ? ' on-screen' : '') + (selected.has(i.key) ? ' picked' : '') + (i.webPage ? ' web-page' : ''), onclick: onRow },
        box,
        thumb,
        el('div', { class: 'info' },
          el('div', { class: 'title', title: d.title },
            i.onScreen ? el('span', { class: 'dot', title: t('item.on_screen') }) : null, d.title),
          d.sub ? el('div', { class: 'sub', title: d.sub }, d.sub) : null,
          el('div', { class: 'meta' },
            el('span', { class: 'badge' }, i.source === 'network' ? kindLabel(i) : i.source || 'page'),
            i.preview ? el('span', { class: 'badge preview', title: t('item.preview_tip') }, t('item.preview')) : null,
            d.meta),
          partRow(i),
        ),
        el('div', { class: 'actions' },
          actionsFor(i),
          copyButton(i),
        ),
      );
    }),
  );
  if (webPages.length) {
    const fold = el('li', { class: 'fold' },
      el('button', { class: 'ghost small', title: t('popup.web_pages_tip'), onclick: () => { showWebPages = !showWebPages; render(); } },
        t(showWebPages ? 'popup.web_pages_hide' : 'popup.web_pages_show', { n: webPages.length })));
    const first = $('#list').querySelector('.web-page');
    $('#list').insertBefore(fold, first);
  }
}

// The list is rebuilt on every update (several times a second while downloading).
// Reusing each thumbnail keeps images from reloading and blinking.
const thumbs = new Map(); // item key -> { src, node }
function thumbOf(i) {
  const src = (i.thumbs || [i.thumb]).join(' ') + '|' + (i.thumbVideo || '') + '|' + i.kind;
  const have = thumbs.get(i.key);
  if (have && have.src === src) return have.node;
  const node = thumbFor(i);
  node.classList.add('clickable');
  if (!node.title) node.title = t('act.preview');
  node.append(el('span', { class: 'play' }, i.kind === 'image' ? '⤢' : '▶'));
  node.addEventListener('click', () => openViewer(items.find((x) => x.key === i.key) || i));
  thumbs.set(i.key, { src, node });
  return node;
}

function copyCommand(url, quality, referer, button, section) {
  navigator.clipboard.writeText(ytdlpCommand(url, quality, referer, section)).then(() => {
    setStatus(t('popup.cmd_copied'));
    if (!button) return;
    const label = button.textContent;
    button.textContent = t('act.copied');
    setTimeout(() => (button.textContent = label), 1500);
  });
}

function copyButton(i) {
  const b = iconButton('copy', t('act.copy_url'), async () => {
    await navigator.clipboard.writeText(i.url);
    b.replaceChildren(icon('check'));
    b.classList.add('ok');
    setTimeout(() => {
      b.replaceChildren(icon('copy'));
      b.classList.remove('ok');
    }, 1000);
  });
  return b;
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

async function load() {
  const r = await send({ type: 'list' }).catch(() => null);
  items = (r && r.items) || [];
  render();
}

// ---------- setup ----------

async function main() {
  await I18N.init();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab ? tab.id : -1;
  const saved = (await chrome.storage.session.get('parts:' + tabId).catch(() => ({})))['parts:' + tabId];
  for (const [k, v] of Object.entries(saved || {})) if (v && typeof v === 'object') parts.set(k, v);

  $('#settings-slot').replaceWith(iconButton('settings', t('app.settings'), () => {
    chrome.runtime.openOptionsPage();
    window.close();
  }, 'ghost'));

  for (const tb of document.querySelectorAll('.tab')) {
    tb.addEventListener('click', () => {
      filter = tb.dataset.filter;
      render();
    });
  }

  $('#clear').addEventListener('click', async () => {
    await send({ type: 'clear' });
    status.clear();
    load();
  });

  const toggle = iconButton('select', t('popup.select'), () => setSelecting(!selecting), 'ghost');
  toggle.id = 'select-toggle';
  $('#select-slot').replaceWith(toggle);
  $('#select-all').addEventListener('click', () => {
    const shown = items.filter((i) => (filter === 'video' ? isVideo(i) : !isVideo(i))).filter(selectable);
    const allOn = shown.every((i) => selected.has(i.key));
    for (const i of shown) allOn ? selected.delete(i.key) : selected.add(i.key);
    render();
  });

  $('#all').addEventListener('click', () => {
    const keys = selecting
      ? items.filter((i) => selected.has(i.key)).map((i) => i.key) // list order
      : items.filter((i) => (filter === 'video' ? isVideo(i) : !isVideo(i))).filter(selectable).map((i) => i.key);
    downloadSeveral(keys, true);
  });

  // Live updates while the popup is open: found items, yt-dlp progress, finished downloads.
  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes['tab:' + tabId] || changes.jobs) load();
  });
  chrome.storage.local.onChanged.addListener((changes) => {
    if (changes.history) load();
  });
  ytQuality = (await chrome.storage.local.get('ytQuality')).ytQuality || 'best';
  exactCuts = (await chrome.storage.local.get('cuts')).cuts === 'exact';
  helperOk = (await send({ type: 'helperStatus' }).catch(() => ({ ok: true }))).ok !== false;

  // Firefox lets users switch off "access all websites"; without it nothing is found.
  const ALL = { origins: ['<all_urls>'] };
  if (chrome.permissions && !(await chrome.permissions.contains(ALL).catch(() => true))) {
    $('#perm').hidden = false;
    $('#grant').addEventListener('click', () => {
      // Must be called straight from the click, with no await before it.
      chrome.permissions.request(ALL).then((ok) => {
        if (ok) {
          $('#perm').hidden = true;
          setStatus(t('popup.perm_ok'));
        }
      });
    });
  }

  $('#page').addEventListener('click', async () => {
    if (!helperOk) {
      // A stream unigrb found here beats the page address (yt-dlp can't run the player).
      const stream = items.find((i) => i.kind === 'hls' && !i.drm);
      if (stream) copyCommand(stream.url, ytQuality, stream.referer || stream.pageUrl);
      else if (tab && /^https?:/.test(tab.url || '')) copyCommand(tab.url, ytQuality);
      else setStatus(tErr('err.no_page'));
      return;
    }
    $('#page').disabled = true;
    setStatus(t('popup.sending'));
    const r = await send({ type: 'ytdlpPage', quality: ytQuality }).catch((e) => ({ error: String(e) }));
    setStatus(r && r.error ? tErr(r.error) : t('popup.sent'));
    $('#page').disabled = false;
    filter = 'video';
    load();
  });

  if (tab && /instagram\.com|threads\.(net|com)/.test(tab.url || '')) setStatus(t('popup.ig_tip'));
  load();
}

main();
