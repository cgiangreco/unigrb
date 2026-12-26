// Settings page: language, yt-dlp helper status, download history.

const $ = (s) => document.querySelector(s);
const missing = new Set(); // history ids whose file turned out to be gone

function fmtWhen(ms) {
  const d = new Date(ms);
  return d.toLocaleDateString(I18N.lang) + ' ' + d.toLocaleTimeString(I18N.lang, { hour: '2-digit', minute: '2-digit' });
}

function baseName(path) {
  return String(path || '').split(/[\\/]/).pop();
}

// ---------- language ----------

function renderLanguages(pref) {
  const sel = $('#lang');
  const auto = el('option', { value: 'auto', textContent: t('s.lang_auto', { lang: I18N.NAMES[I18N.browserLang()] }) });
  sel.replaceChildren(auto, ...I18N.langs.map((l) => el('option', { value: l, textContent: I18N.NAMES[l] })));
  sel.value = pref;
}

// ---------- helper ----------

async function checkHelper() {
  const dot = $('#helper-dot');
  const text = $('#helper-text');
  dot.className = 'state';
  text.textContent = t('s.helper_checking');
  const r = await chrome.runtime.sendMessage({ type: 'ping' }).catch((e) => ({ error: String(e) }));
  if (r && !r.error && r.ytdlp) {
    dot.className = 'state ok';
    text.textContent = t('s.helper_ok', { v: r.version || '?' });
    $('#helper-hint').hidden = true;
  } else {
    dot.className = 'state bad';
    text.textContent = r && r.error ? tErr(r.error) : 'yt-dlp was not found';
    $('#helper-hint').hidden = false;
  }
}

// ---------- history ----------

function statusText(e) {
  if (missing.has(e.id)) return el('span', { class: 'gone' }, t('act.file_missing'));
  if (e.status === 'running') return el('span', { class: 'run' }, t('s.running'));
  if (e.status === 'error') return el('span', { class: 'err', title: e.error ? tErr(e.error) : '' }, t('s.error'));
  if (e.status === 'cancelled') return el('span', {}, t('s.cancelled'));
  return null;
}

function renderHistory(history) {
  $('#count').textContent = t('s.history_n', { n: history.length });
  $('#history-empty').hidden = history.length > 0;
  $('#clear-history').disabled = history.length === 0;
  $('#history').replaceChildren(...history.map((e) => {
    const done = e.status === 'complete' && !missing.has(e.id);
    const open = () => openHistoryEntry(e).then((ok) => {
      if (!ok) {
        missing.add(e.id);
        load();
      }
    });
    const meta = [
      fmtWhen(e.at),
      e.user && (e.source === 'instagram' || e.source === 'threads') ? '@' + e.user : e.user,
      e.source,
      e.quality ? (e.quality === 'best' ? t('q.best') : e.quality) : null,
      baseName(e.file),
    ].filter(Boolean).join(' · ');
    const st = statusText(e);
    return el('li', { class: 'entry' },
      thumbFor({ thumb: e.thumb, kind: e.kind, url: e.url }),
      el('div', { class: 'info' },
        el('div', { class: 'title' + (done ? ' link' : ''), title: done ? t('act.open') : e.title, onclick: done ? open : null }, e.title || e.url),
        el('div', { class: 'meta', title: e.file || e.url }, st, st ? ' · ' : '', meta),
      ),
      el('div', { class: 'actions' },
        done ? iconButton('external', t('act.open'), open) : null,
        done ? iconButton('folder', t('act.show_folder'), () => showHistoryEntry(e)) : null,
        iconButton('x', t('s.remove'), async () => {
          await chrome.runtime.sendMessage({ type: 'histRemove', id: e.id });
        }),
      ),
    );
  }));
}

async function load() {
  const { history = [] } = await chrome.storage.local.get('history');
  renderHistory(history);
}

// Two clicks to clear, no dialog: the first arms the button for 3 seconds.
function setupClear() {
  const b = $('#clear-history');
  let armed = 0;
  b.addEventListener('click', async () => {
    if (!armed) {
      b.textContent = t('s.clear_confirm');
      b.classList.add('confirm');
      armed = setTimeout(() => {
        armed = 0;
        b.textContent = t('s.clear');
        b.classList.remove('confirm');
      }, 3000);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    b.textContent = t('s.clear');
    b.classList.remove('confirm');
    await chrome.runtime.sendMessage({ type: 'histClear' });
  });
}

// ---------- setup ----------

async function main() {
  await I18N.init();
  document.title = `${t('s.title')} – unigrb`;
  $('#version').textContent = t('s.version', { v: chrome.runtime.getManifest().version });
  const { lang = 'auto' } = await chrome.storage.local.get('lang');
  renderLanguages(lang);

  // Switching language re-renders this page right away; other pages pick it up when opened.
  $('#lang').addEventListener('change', async () => {
    await chrome.storage.local.set({ lang: $('#lang').value });
    await I18N.init();
    document.title = `${t('s.title')} – unigrb`;
    $('#version').textContent = t('s.version', { v: chrome.runtime.getManifest().version });
    renderLanguages($('#lang').value);
    checkHelper();
    load();
  });

  const { previews = false } = await chrome.storage.local.get('previews');
  $('#previews').checked = previews;
  $('#previews').addEventListener('change', () => chrome.storage.local.set({ previews: $('#previews').checked }));
  const { multi = 'ask' } = await chrome.storage.local.get('multi');
  $('#multi').value = multi;
  $('#multi').addEventListener('change', () => chrome.storage.local.set({ multi: $('#multi').value }));
  const { cuts = 'fast' } = await chrome.storage.local.get('cuts');
  $('#cuts').value = cuts;
  $('#cuts').addEventListener('change', () => chrome.storage.local.set({ cuts: $('#cuts').value }));
  const { badge = 'both' } = await chrome.storage.local.get('badge');
  $('#badge').value = badge;
  $('#badge').addEventListener('change', () => chrome.storage.local.set({ badge: $('#badge').value }));
  const { redownload = 'ask' } = await chrome.storage.local.get('redownload');
  $('#redownload').value = redownload;
  $('#redownload').addEventListener('change', () => chrome.storage.local.set({ redownload: $('#redownload').value }));

  chrome.storage.local.onChanged.addListener((changes) => {
    if (changes.history) load();
    if (changes.redownload) $('#redownload').value = changes.redownload.newValue || 'ask';
    if (changes.cuts) $('#cuts').value = changes.cuts.newValue || 'fast';
    if (changes.badge) $('#badge').value = changes.badge.newValue || 'both';
    if (changes.multi) $('#multi').value = changes.multi.newValue || 'ask';
    if (changes.previews) $('#previews').checked = !!changes.previews.newValue;
  });
  setupClear();
  checkHelper();
  load();
}

main();
