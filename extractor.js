// Runs in the page's own JavaScript world (MAIN) at document_start.
// It watches the JSON the page loads (fetch/XHR and embedded <script> data) and
// <video> elements, and reports real media URLs to relay.js via postMessage.
//
// Why: sites like Instagram play video through MediaSource (blob: URLs fed with
// separate audio/video chunks), so sniffing the network alone only finds pieces.
// Their API responses, however, contain the complete progressive MP4 URLs.
(() => {
  'use strict';
  if (window.__unigrbInstalled) return;
  try {
    Object.defineProperty(window, '__unigrbInstalled', { value: true });
  } catch {
    return;
  }

  const MSG = '__unigrb__';
  const HOST = location.hostname;
  const SITE = /(^|\.)instagram\.com$/.test(HOST) ? 'instagram'
    : /(^|\.)threads\.(net|com)$/.test(HOST) ? 'threads'
    : /(^|\.)facebook\.com$/.test(HOST) ? 'facebook'
    : /(^|\.)(twitter|x)\.com$/.test(HOST) ? 'twitter'
    : /(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(HOST) ? 'youtube'
    : 'page';
  const META_SITE = SITE === 'instagram' || SITE === 'threads';
  // Sites where generic "any .mp4 URL" scanning only finds noise.
  const NO_GENERIC = META_SITE || SITE === 'youtube';

  // Cheap pre-filter: only parse responses that could contain media.
  const KEYWORDS = [
    'video_versions', 'image_versions2', 'video_url', 'display_url',
    'playable_url', 'browser_native', 'hd_src', 'sd_src',
    '.mp4', '.m3u8', '.webm', '.mpd', '.mov', 'contentUrl',
  ];
  const MEDIA_EXT = /\.(mp4|m4v|webm|mov|mkv|m3u8|mpd)(?:[?#]|$)/i;
  const FB_KEYS = [
    'browser_native_hd_url', 'playable_url_quality_hd', 'hd_src_no_ratelimit', 'hd_src',
    'browser_native_sd_url', 'playable_url', 'sd_src_no_ratelimit', 'sd_src',
  ];
  const TEXTY = /json|javascript|text\/plain/i;
  const MAX_TEXT = 25e6;
  const MAX_NODES = 300000;
  const CDN_KEY_BY_PATH = /(^|\.)(cdninstagram\.com|fbcdn\.net|twimg\.com)$/i;

  // ---------- helpers ----------

  function abs(u) {
    if (typeof u !== 'string' || !u) return null;
    try {
      const x = new URL(u, location.href);
      return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null;
    } catch {
      return null;
    }
  }

  // Must match keyOf() in background.js.
  function keyOf(url) {
    try {
      const x = new URL(url);
      if (MEDIA_EXT.test(x.pathname) || CDN_KEY_BY_PATH.test(x.hostname)) return x.origin + x.pathname;
      return x.href;
    } catch {
      return url;
    }
  }

  function kindOf(url) {
    const m = /\.(m3u8|mpd)(?:[?#]|$)/i.exec(url);
    if (!m) return 'video';
    return m[1].toLowerCase() === 'm3u8' ? 'hls' : 'dash';
  }

  function area(x) {
    return (Number(x && x.width) || 0) * (Number(x && x.height) || 0);
  }

  function pickLargest(list) {
    let best = null;
    for (const c of list || []) {
      if (!c || typeof c.url !== 'string') continue;
      if (!best || area(c) > area(best)) best = c;
    }
    return best;
  }

  function bestImage(node) {
    const c = pickLargest(node.image_versions2 && node.image_versions2.candidates);
    return c ? c.url : (node.display_url || node.thumbnail_src || undefined);
  }

  // ---------- batching to the extension ----------

  const sent = new Map(); // key -> how much info we already reported
  let queue = [];
  let timer = 0;

  function emit(item) {
    item.url = abs(item.url);
    if (!item.url) return;
    if (/[?&](bytestart|byteend)=/i.test(item.url)) return; // stream chunk, not a file
    item.key = keyOf(item.url);
    if (item.thumb && !/^data:image\/jpeg;base64,/.test(item.thumb)) item.thumb = abs(item.thumb) || undefined;
    for (const k of Object.keys(item)) if (item[k] == null || item[k] === '') delete item[k];
    const richness = Object.keys(item).length;
    if ((sent.get(item.key) || 0) >= richness) return;
    sent.set(item.key, richness);
    queue.push(item);
    if (!timer) timer = setTimeout(flush, 250);
  }

  function flush() {
    timer = 0;
    const items = queue;
    queue = [];
    if (items.length) window.postMessage({ [MSG]: true, items }, '*');
  }

  // ---------- JSON walking ----------

  function igContext(node, ctx) {
    const cap = (node.caption && node.caption.text)
      ?? (node.edge_media_to_caption && node.edge_media_to_caption.edges
        && node.edge_media_to_caption.edges[0] && node.edge_media_to_caption.edges[0].node
        && node.edge_media_to_caption.edges[0].node.text);
    return {
      user: (node.user && node.user.username) || (node.owner && node.owner.username) || ctx.user,
      code: node.code || node.shortcode || ctx.code,
      takenAt: node.taken_at || node.taken_at_timestamp || ctx.takenAt,
      caption: typeof cap === 'string' ? cap.slice(0, 200) : ctx.caption,
      index: ctx.index,
      count: ctx.count,
    };
  }

  function igBase(c, node) {
    const id = String(node.pk ?? node.id ?? '').split('_')[0];
    return {
      source: SITE === 'threads' ? 'threads' : 'instagram',
      user: c.user, code: c.code, takenAt: c.takenAt, caption: c.caption,
      index: c.index, count: c.count, id: /^\d+$/.test(id) ? id : undefined,
    };
  }

  const IG_SKIP = [
    'video_versions', 'image_versions2', 'carousel_media', 'edge_sidecar_to_children',
    'video_url', 'display_url', 'display_resources', 'thumbnail_src',
    'thumbnail_resources', 'video_dash_manifest',
  ];

  function walkRoot(root) {
    try {
      walk(root, {}, 0, { n: 0 });
    } catch {
      /* never break the page */
    }
  }

  function walk(node, ctx, depth, budget) {
    if (!node || typeof node !== 'object' || depth > 80 || ++budget.n > MAX_NODES) return;
    if (Array.isArray(node)) {
      for (const v of node) {
        if (typeof v === 'string') genericString(v, undefined);
        else walk(v, ctx, depth + 1, budget);
      }
      return;
    }

    const skip = new Set();

    // --- Instagram / Threads: current API shape and legacy GraphQL shape ---
    const hasVideoVersions = Array.isArray(node.video_versions) && node.video_versions.length > 0;
    const isIgItem = hasVideoVersions || (node.image_versions2 && typeof node.media_type === 'number');
    const isIgLegacy = typeof node.shortcode === 'string'
      && (typeof node.video_url === 'string' || typeof node.display_url === 'string');

    if (isIgItem || isIgLegacy) {
      const c = igContext(node, ctx);
      let children = null;
      if (Array.isArray(node.carousel_media)) children = node.carousel_media;
      else if (node.edge_sidecar_to_children && Array.isArray(node.edge_sidecar_to_children.edges)) {
        children = node.edge_sidecar_to_children.edges.map((e) => e && e.node);
      }

      if (children && children.length) {
        children.forEach((child, i) =>
          walk(child, { ...c, index: i + 1, count: children.length }, depth + 1, budget));
      } else if (isIgItem) {
        if (hasVideoVersions) {
          const best = pickLargest(node.video_versions);
          if (best) {
            emit({
              ...igBase(c, node), kind: 'video', url: best.url,
              width: best.width, height: best.height,
              duration: node.video_duration, thumb: bestImage(node),
            });
          }
        } else if (node.media_type === 1) {
          const img = pickLargest(node.image_versions2.candidates);
          if (img) {
            emit({
              ...igBase(c, node), kind: 'image', url: img.url,
              width: img.width, height: img.height, thumb: img.url,
            });
          }
        }
      } else if (typeof node.video_url === 'string') {
        emit({
          ...igBase(c, node), kind: 'video', url: node.video_url,
          width: node.dimensions && node.dimensions.width,
          height: node.dimensions && node.dimensions.height,
          duration: node.video_duration, thumb: node.display_url,
        });
      } else if (node.is_video === false && typeof node.display_url === 'string') {
        emit({
          ...igBase(c, node), kind: 'image', url: node.display_url,
          width: node.dimensions && node.dimensions.width,
          height: node.dimensions && node.dimensions.height,
          thumb: node.display_url,
        });
      }
      IG_SKIP.forEach((k) => skip.add(k));
      ctx = c;
    }

    if (!NO_GENERIC) {
      // --- Facebook-style video objects ---
      const fbKey = FB_KEYS.find((k) => typeof node[k] === 'string' && node[k]);
      if (fbKey) {
        const thumb = (node.preferred_thumbnail && node.preferred_thumbnail.image && node.preferred_thumbnail.image.uri)
          || (node.thumbnailImage && node.thumbnailImage.uri);
        emit({
          source: SITE === 'facebook' ? 'facebook' : 'page', kind: 'video', url: node[fbKey],
          width: node.original_width || node.width, height: node.original_height || node.height,
          quality: /hd/.test(fbKey) ? 'HD' : 'SD', thumb,
        });
        FB_KEYS.forEach((k) => skip.add(k));
      }

      // --- X/Twitter-style variant lists: keep the highest-bitrate MP4 ---
      if (typeof node.media_url_https === 'string') ctx = { ...ctx, thumb: node.media_url_https };
      if (Array.isArray(node.variants) && node.variants.some((v) => v && typeof v.url === 'string')) {
        const mp4 = node.variants.filter((v) => v && typeof v.url === 'string'
          && (v.content_type === 'video/mp4' || /\.mp4(?:[?#]|$)/i.test(v.url)));
        if (mp4.length) {
          const best = mp4.reduce((a, b) => ((Number(b.bitrate) || 0) > (Number(a.bitrate) || 0) ? b : a));
          const m = /\/(\d{2,5})x(\d{2,5})\//.exec(best.url);
          emit({
            source: SITE === 'twitter' ? 'twitter' : 'page', kind: 'video', url: best.url,
            width: m ? +m[1] : undefined, height: m ? +m[2] : undefined, thumb: ctx.thumb,
          });
        }
        skip.add('variants');
      }

      // --- schema.org VideoObject (JSON-LD) ---
      if (node['@type'] === 'VideoObject' && typeof node.contentUrl === 'string') {
        const t = Array.isArray(node.thumbnailUrl) ? node.thumbnailUrl[0] : node.thumbnailUrl;
        emit({
          source: 'page', kind: kindOf(node.contentUrl), url: node.contentUrl,
          title: typeof node.name === 'string' ? node.name : undefined,
          thumb: typeof t === 'string' ? t : undefined,
        });
        skip.add('contentUrl');
      }
    }

    for (const k in node) {
      if (skip.has(k)) continue;
      let v;
      try {
        v = node[k];
      } catch {
        continue;
      }
      if (typeof v === 'string') {
        genericString(v, typeof node.title === 'string' ? node.title.slice(0, 200) : undefined);
      } else if (v && typeof v === 'object') {
        walk(v, ctx, depth + 1, budget);
      }
    }
  }

  // Generic: any string that is a URL to a media file.
  function genericString(v, title) {
    if (!NO_GENERIC && v.length < 4096 && MEDIA_EXT.test(v) && /^(https?:)?\/\//i.test(v)) {
      emit({ source: 'page', kind: kindOf(v), url: v, title });
    }
  }

  function handleText(text) {
    if (SITE === 'youtube') return; // handled by yt-dlp; its JSON has no usable file URLs
    if (typeof text !== 'string' || text.length < 20 || text.length > MAX_TEXT) return;
    if (!KEYWORDS.some((k) => text.includes(k))) return;
    let t = text.trimStart();
    if (t.startsWith('for (;;);')) t = t.slice(9);
    try {
      walkRoot(JSON.parse(t));
      return;
    } catch {
      /* maybe several JSON documents, one per line (streamed responses) */
    }
    for (const line of t.split('\n')) {
      const l = line.trim();
      if (l[0] !== '{' && l[0] !== '[') continue;
      try {
        walkRoot(JSON.parse(l));
      } catch {
        /* not JSON */
      }
    }
  }

  function later(fn, arg) {
    setTimeout(() => {
      try {
        fn(arg);
      } catch {
        /* ignore */
      }
    }, 0);
  }

  // ---------- network hooks ----------

  // HLS playlists by content ("#EXTM3U"): players built on hls.js, video.js or shaka
  // often load them from addresses without ".m3u8" and with a generic content type.
  // The text goes along, so the playlist doesn't have to be fetched again.
  function checkPlaylist(url, text) {
    if (SITE === 'youtube') return; // yt-dlp handles youtube
    if (typeof text !== 'string' || text.length > 2e6 || !text.trimStart().startsWith('#EXTM3U')) return;
    emit({ source: 'page', kind: 'hls', url, referer: location.href, m3u8: text });
  }

  // Frame thumbnail: the cover image (poster) of the video playing in this frame, or a
  // small snapshot of it (works for hls.js/MSE players; a locked video is skipped).
  // The service worker gives it to entries from this frame that have no thumbnail.
  // Not on sites with many videos per page, where it could land on the wrong entry.
  function playingVideo() {
    let best = null;
    for (const v of document.querySelectorAll('video')) {
      if (!v.videoWidth || v.readyState < 2) continue;
      if (!best || v.clientWidth * v.clientHeight > best.clientWidth * best.clientHeight) best = v;
    }
    return best;
  }
  function snapshot(v) {
    try {
      const w = 240;
      const h = Math.round((w * v.videoHeight) / v.videoWidth) || 135;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(v, 0, 0, w, h);
      const url = c.toDataURL('image/jpeg', 0.72);
      return url.length < 40000 ? url : null;
    } catch {
      return null; // cross-origin video without CORS: the browser locks it
    }
  }
  let frameThumbSent = '';
  function frameThumb() {
    const v = playingVideo();
    const posterEl = document.querySelector('video[poster]');
    const thumb = (v && v.poster && abs(v.poster)) || (v && v.currentTime > 0.2 && snapshot(v)) || (posterEl && abs(posterEl.poster));
    if (!thumb) return;
    const id = v ? (v.currentSrc || '') + '|' + v.poster : thumb; // once per video
    if (id === frameThumbSent) return;
    frameThumbSent = id;
    window.postMessage({
      [MSG]: true,
      frameThumb: {
        thumb,
        // The playing file's address; a blob: (hls.js/MSE player) means a stream.
        src: v && /^https?:/.test(v.currentSrc || '') ? v.currentSrc : undefined,
        width: v ? v.videoWidth : undefined,
        height: v ? v.videoHeight : undefined,
        duration: v && Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : undefined,
      },
    }, '*');
  }
  if (SITE === 'page') {
    setInterval(frameThumb, 2000);
    // As soon as a video shows a picture, not only at the next round.
    let soon = 0;
    const quick = () => {
      if (!soon) soon = setTimeout(() => ((soon = 0), frameThumb()), 150);
    };
    document.addEventListener('loadeddata', quick, true);
    document.addEventListener('playing', quick, true);
    document.addEventListener('timeupdate', (e) => {
      if (!frameThumbSent && e.target && e.target.currentTime > 0.5) quick();
    }, true);
  }

  // Playlists are small text files; don't read video segments as text.
  const PLAYLIST_CT = /mpegurl|text\/plain|octet-stream|^$/i;
  const SEGMENT_EXT = /\.(ts|m4s|mp4|m4a|m4v|aac|mp3|webm|jpe?g|png|gif|webp|woff2?|js|css)(?:[?#]|$)/i;

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    const wrapped = function fetch(...args) {
      const p = nativeFetch.apply(this, args);
      p.then((res) => {
        try {
          const ct = res.headers.get('content-type') || '';
          const len = Number(res.headers.get('content-length')) || 0;
          const mayBePlaylist = PLAYLIST_CT.test(ct) && !SEGMENT_EXT.test(res.url)
            && (/mpegurl|text/i.test(ct) ? len < 2e6 : len > 0 && len < 3e5);
          if (mayBePlaylist && !TEXTY.test(ct)) {
            res.clone().text().then((text) => checkPlaylist(res.url, text), () => {});
            return;
          }
          if (!TEXTY.test(ct) || len > MAX_TEXT) return;
          if (mayBePlaylist) res.clone().text().then((text) => checkPlaylist(res.url, text), () => {});
          res.clone().text().then((text) => later(handleText, text), () => {});
        } catch {
          /* ignore */
        }
      }, () => {});
      return p;
    };
    window.fetch = wrapped;
  }

  const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XHR) {
    const nativeSend = XHR.send;
    const onLoad = function () {
      try {
        const ct = this.getResponseHeader('content-type') || '';
        if ((this.responseType === '' || this.responseType === 'text') && !SEGMENT_EXT.test(this.responseURL || '')) {
          const text = this.responseText;
          if (text && text.length < 2e6 && text.trimStart().startsWith('#EXTM3U')) {
            checkPlaylist(this.responseURL, text);
            return;
          }
        }
        if (!TEXTY.test(ct)) return;
        if (this.responseType === '' || this.responseType === 'text') later(handleText, this.responseText);
        else if (this.responseType === 'json' && this.response) later(walkRoot, this.response);
      } catch {
        /* ignore */
      }
    };
    XHR.send = function send(...args) {
      try {
        this.addEventListener('load', onLoad);
      } catch {
        /* ignore */
      }
      return nativeSend.apply(this, args);
    };
  }

  // ---------- DOM scanning ----------

  const doneScripts = new WeakSet();

  function considerSrc(src, poster, v) {
    if (!src || src.startsWith('blob:') || src.startsWith('data:')) return;
    emit({ source: 'page', kind: kindOf(src), url: src, thumb: poster || undefined, referer: location.href, preview: v && isPreview(v, src) ? true : undefined });
  }

  // Hover previews on video sites: small, looping, muted, no controls.
  function isPreview(v, src) {
    if (/[/_.-](preview|thumbs?|teaser|trailer)[/_.-]/i.test(src)) return true;
    return v.loop && v.muted && !v.controls && (v.clientWidth || 0) < 520;
  }

  // The page's own thumbnail for its video (what link previews show), only on pages
  // about one video (og:type video.* or a VideoObject in the page data).
  let pageThumbSent = '';
  function pageThumb() {
    let top = false;
    try {
      top = window.top === window;
    } catch {
      /* cross-origin frame */
    }
    if (!top || SITE !== 'page') return;
    const meta = (sel) => {
      const m = document.querySelector(sel);
      return m ? m.getAttribute('content') : '';
    };
    let isVideoPage = /^video/i.test(meta('meta[property="og:type"]'));
    let img = meta('meta[property="og:image"]') || meta('meta[name="og:image"]') || meta('meta[name="twitter:image"]') || meta('meta[property="twitter:image"]');
    for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const list = [].concat(JSON.parse(sc.textContent));
        for (const o of list.flatMap((x) => (x && x['@graph']) || [x])) {
          if (!o || !/VideoObject/.test([].concat(o['@type']).join(' '))) continue;
          isVideoPage = true;
          const t = [].concat(o.thumbnailUrl || o.thumbnail || [])[0];
          const u = typeof t === 'string' ? t : t && (t.url || t.contentUrl);
          if (u) img = u;
        }
      } catch {
        /* not JSON */
      }
    }
    const url = isVideoPage && img ? abs(img) : '';
    if (!url || url === pageThumbSent) return;
    pageThumbSent = url;
    window.postMessage({ [MSG]: true, pageThumb: url }, '*');
  }

  // ---------- pictures (all sites but Instagram/Threads, which report them from page data) ----------
  // Only images the page has already loaded and that are big (both sides ≥ 200 px):
  // icons, avatars and the small thumbnails of video grids stay out. Reads sizes only,
  // never loads anything itself.

  const IMG_EXT = /\.(jpe?g|png|webp|gif|avif)(?:[?#]|$)/i;
  const MIN_SIDE = 200;
  const MAX_IMGS = 3000; // looked at per scan
  const imgSeen = new WeakMap(); // <img> -> { src it showed when looked at, key it was reported as }

  // X: the same picture in its original size (pbs.twimg.com/media/…?name=orig).
  function fullSize(url) {
    try {
      const u = new URL(url);
      if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
        u.searchParams.set('name', 'orig');
        return u.href;
      }
    } catch {
      /* ignore */
    }
    return url;
  }

  // The largest candidate in srcset ("a.jpg 640w, b.jpg 1280w" / "… 2x").
  function largestSrcset(img) {
    let best = null;
    let bestN = 0;
    for (const part of (img.getAttribute('srcset') || '').split(/,\s+/)) {
      const [u, d] = part.trim().split(/\s+/);
      const n = parseFloat(d) || 1;
      if (u && n > bestN) {
        best = u;
        bestN = n;
      }
    }
    return best ? abs(best) : null;
  }

  function scanImages() {
    if (META_SITE || SITE === 'youtube') return;
    const imgs = document.images;
    for (let n = 0; n < imgs.length && n < MAX_IMGS; n++) {
      const img = imgs[n];
      const seen = imgSeen.get(img);
      if (seen && seen.src === img.currentSrc) continue;
      if (!img.complete || img.naturalWidth < MIN_SIDE || img.naturalHeight < MIN_SIDE) continue;
      const shown = abs(img.currentSrc || img.src);
      if (!shown || /\.svg(?:[?#]|$)/i.test(shown)) continue;
      imgSeen.set(img, { src: img.currentSrc, key: '' });
      // A picture linked to its full-size file (galleries): that file instead.
      const a = img.closest('a[href]');
      const linked = a && IMG_EXT.test(a.getAttribute('href') || '') ? abs(a.href) : null;
      const big = linked || largestSrcset(img) || shown;
      const url = fullSize(big);
      const exact = url === shown;
      const alt = (img.getAttribute('alt') || '').trim();
      emit({
        source: SITE === 'twitter' ? 'twitter' : SITE === 'facebook' ? 'facebook' : 'page',
        kind: 'image', url, thumb: shown, referer: location.href,
        width: exact ? img.naturalWidth : undefined,
        height: exact ? img.naturalHeight : undefined,
        caption: alt ? alt.slice(0, 200) : undefined,
      });
      imgSeen.set(img, { src: img.currentSrc, key: keyOf(url) });
    }
  }

  function scanDom() {
    if (!document.documentElement) return;
    try {
      scanImages();
    } catch {
      /* ignore */
    }
    pageThumb();
    for (const s of document.querySelectorAll('script[type="application/json"],script[type="application/ld+json"]')) {
      if (doneScripts.has(s)) continue;
      doneScripts.add(s);
      handleText(s.textContent);
    }
    if (NO_GENERIC) return;
    for (const v of document.querySelectorAll('video')) {
      considerSrc(v.currentSrc || v.getAttribute('src') && v.src, v.poster, v);
      for (const so of v.querySelectorAll('source')) considerSrc(so.src, v.poster, v);
    }
    for (const m of document.querySelectorAll(
      'meta[property^="og:video"],meta[name^="og:video"],meta[name="twitter:player:stream"],meta[property="twitter:player:stream"]')) {
      const c = m.getAttribute('content');
      if (c && MEDIA_EXT.test(c)) considerSrc(abs(c));
    }
  }

  let scanTimer = 0;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      try {
        scanDom();
      } catch {
        /* ignore */
      }
    }, 800);
  }

  document.addEventListener('DOMContentLoaded', scheduleScan);
  window.addEventListener('load', scheduleScan);
  document.addEventListener('play', scheduleScan, true);
  document.addEventListener('loadedmetadata', scheduleScan, true);
  // Pictures that load later (lazy loading, infinite scroll).
  document.addEventListener('load', (e) => {
    if (e.target && e.target.tagName === 'IMG') scheduleScan();
  }, true);
  const startObserver = () => {
    if (!document.documentElement) return false;
    new MutationObserver(scheduleScan).observe(document.documentElement, { childList: true, subtree: true });
    return true;
  };
  if (!startObserver()) document.addEventListener('readystatechange', startObserver, { once: true });
  scheduleScan();

  // ---------- what is on screen right now ----------
  // Sends a list of tokens (in screen order) naming the media currently visible,
  // so the popup can put those first. Tokens: "code:<post code>", "id:<media id>",
  // "key:<media url key>". They match the fields of the found items.

  const CODE_RE = /\/(?:p|reels?|tv)\/([A-Za-z0-9_-]{5,})/;
  const STORY_RE = /\/stories\/[^/]+\/(\d+)/;
  const POST_LINKS = 'a[href*="/p/"],a[href*="/reel/"],a[href*="/reels/"],a[href*="/tv/"]';
  let lastVisible = '';

  function isVisible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    const w = Math.min(r.right, vw) - Math.max(r.left, 0);
    return h > 0 && w > 0 && h >= Math.min(r.height, vh) * 0.4;
  }

  // YouTube: the video in the address bar (watch, shorts, live, or an embed
  // iframe on another site) is listed as one item that yt-dlp downloads.
  function youtubeId() {
    if (SITE !== 'youtube') return null;
    const u = new URL(location.href);
    const id = u.pathname === '/watch' ? u.searchParams.get('v')
      : (/^\/(?:shorts|live|embed|v)\/([\w-]{11})/.exec(u.pathname) || [])[1];
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  }

  // Title and channel straight from YouTube's player on the page. Only trusted
  // when the player reports the same video id (it lags during navigation).
  function youtubePlayerInfo(id) {
    for (const p of document.querySelectorAll('#movie_player, #shorts-player, .html5-video-player')) {
      try {
        const d = typeof p.getVideoData === 'function' && p.getVideoData();
        if (d && d.video_id === id && d.title) {
          const len = typeof p.getDuration === 'function' ? Number(p.getDuration()) : 0;
          return {
            title: String(d.title).slice(0, 300), user: d.author ? String(d.author).slice(0, 100) : undefined,
            duration: Number.isFinite(len) && len > 0 && !(d.isLive) ? Math.round(len) : undefined,
          };
        }
      } catch {
        /* not ready */
      }
    }
    return {};
  }

  function reportYoutube() {
    const id = youtubeId();
    if (!id) return;
    emit({
      ...youtubePlayerInfo(id),
      source: 'youtube', kind: 'ytdlp', id,
      url: location.pathname.startsWith('/shorts/') ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`,
      thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    });
  }

  function visibleTokens() {
    const out = [];
    const seen = new Set();
    const add = (t) => {
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    };
    if (SITE === 'youtube') {
      reportYoutube();
      const id = youtubeId();
      if (id) add('id:' + id);
    } else if (META_SITE) {
      // The post/reel/story in the address bar is the one being looked at.
      const m = CODE_RE.exec(location.pathname);
      if (m) add('code:' + m[1]);
      const st = STORY_RE.exec(location.pathname);
      if (st) add('id:' + st[1]);
      for (const a of document.querySelectorAll(POST_LINKS)) {
        const lm = CODE_RE.exec(a.getAttribute('href') || '');
        if (lm && !seen.has('code:' + lm[1]) && isVisible(a)) add('code:' + lm[1]);
      }
    } else {
      for (const v of document.querySelectorAll('video')) {
        const src = abs(v.currentSrc || v.getAttribute('src') || '');
        if (src && isVisible(v)) add('key:' + keyOf(src));
      }
      const imgs = document.images;
      for (let n = 0; n < imgs.length && n < MAX_IMGS; n++) {
        const seen = imgSeen.get(imgs[n]);
        if (seen && seen.key && isVisible(imgs[n])) add('key:' + seen.key);
      }
    }
    return out;
  }

  function reportVisible() {
    if (document.hidden || !document.documentElement) return;
    const tokens = visibleTokens().slice(0, 200);
    const sig = tokens.join('|');
    if (sig === lastVisible) return;
    lastVisible = sig;
    window.postMessage({ [MSG]: true, visible: tokens }, '*');
  }

  let visTimer = 0;
  function scheduleVisible() {
    if (visTimer) return;
    visTimer = setTimeout(() => {
      visTimer = 0;
      try {
        reportVisible();
      } catch {
        /* ignore */
      }
    }, 350);
  }

  window.addEventListener('scroll', scheduleVisible, { capture: true, passive: true });
  window.addEventListener('resize', scheduleVisible, { passive: true });
  window.addEventListener('popstate', scheduleVisible);
  document.addEventListener('visibilitychange', () => {
    lastVisible = ''; // resend when the tab comes back
    scheduleVisible();
  });
  document.addEventListener('play', scheduleVisible, true);
  for (const fn of ['pushState', 'replaceState']) {
    const native = history[fn];
    history[fn] = function (...args) {
      const r = native.apply(this, args);
      scheduleVisible();
      return r;
    };
  }
  // DOM changes (infinite scroll, modals) and anything missed above.
  setInterval(scheduleVisible, 1000);
})();
