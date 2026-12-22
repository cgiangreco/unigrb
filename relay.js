// Isolated-world content script: forwards what extractor.js found to the service worker.
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || e.data.__unigrb__ !== true) return;
  let msg = null;
  if (Array.isArray(e.data.items) && e.data.items.length) {
    msg = { type: 'found', items: e.data.items.slice(0, 500) };
  } else if (e.data.frameThumb && typeof e.data.frameThumb.thumb === 'string' && e.data.frameThumb.thumb.length <= 40000) {
    const f = e.data.frameThumb;
    msg = { type: 'frameThumb', thumb: f.thumb, src: typeof f.src === 'string' ? f.src.slice(0, 4096) : undefined, width: f.width, height: f.height, duration: f.duration };
  } else if (typeof e.data.pageThumb === 'string' && /^https?:\/\//.test(e.data.pageThumb) && e.data.pageThumb.length <= 4096) {
    msg = { type: 'pageThumb', thumb: e.data.pageThumb };
  } else if (Array.isArray(e.data.visible)) {
    msg = { type: 'visible', tokens: e.data.visible.filter((t) => typeof t === 'string').slice(0, 200) };
  }
  if (!msg) return;
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch {
    // Extension was reloaded; this page's script is orphaned until the page reloads.
  }
});

// The service worker asks for a re-report (see extractor.js).
chrome.runtime.onMessage.addListener((m) => {
  if (m && m.type === 'unigrb-rescan') window.postMessage({ __unigrb__: true, rescan: true }, '*');
});
