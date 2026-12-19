// Isolated-world content script: forwards what extractor.js found to the service worker.
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || e.data.__unigrb__ !== true) return;
  let msg = null;
  if (Array.isArray(e.data.items) && e.data.items.length) {
    msg = { type: 'found', items: e.data.items.slice(0, 500) };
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
