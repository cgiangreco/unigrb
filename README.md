<p align="center"><img src="icons/icon128.png" width="96" alt="unigrb logo"></p>

<h1 align="center">unigrb</h1>

<p align="center"><b>one extension for every video and picture. instagram included. fully open source.</b></p>

<p align="center">chrome · brave · edge · vivaldi · opera · firefox</p>

## why

**most video downloader extensions don't work on instagram anymore.** instagram doesn't serve normal video files to the page. it streams separate audio and video chunks, so the usual "grab the `<video>` link" trick gets you nothing, or a silent half-video.

**the ones that do work keep disappearing.** instagram downloaders tend to get pulled from the chrome web store, so you end up hunting for a new one every few months. that's why unigrb isn't in any store: you install it straight from this repo, and nobody can take it away from you.

**and most of the rest look shady.** closed source, minified code, "allow access to all your data on all websites", ads, trackers, and no idea where your browsing goes. a downloader needs to see the pages you visit, so you should be able to read exactly what it does with them.

**unigrb is the opposite:**

- 🔓 **fully open source.** plain, readable javascript. no minification, no bundler, no build step needed to run it.
- 🙈 **collects nothing.** no analytics, no servers, no accounts. everything stays in your browser and on your machine ([privacy](#privacy)).
- 📸 **actually works on instagram.** it reads the data instagram's own app uses and gets the real full-quality mp4 with sound: posts, reels, carousels, stories and highlights. scroll a profile and download everything at once.
- 🌐 **universal.** threads, facebook, x, direct video files and hls streams out of the box. add the optional `yt-dlp` helper for youtube and 1000+ other sites. one extension instead of five.
- 🪶 **tiny and dependency-free.** a handful of files you can read in an afternoon.
- 🌍 **speaks your language.** english, deutsch, français, español, italiano, português, nederlands, polski, türkçe, русский, 日本語, 中文, 한국어.

## what it does

unigrb is a Manifest V3 browser extension for Chromium browsers and Firefox. It finds the videos and pictures on any page and downloads them, including **Instagram** (posts, reels, carousels, stories/highlights), **Threads**, **Facebook** and **X**, plus **YouTube** and 1000+ other sites with the optional local `yt-dlp` helper. It also has a preview tab, puts what's on your screen right now at the top of the list, and names Instagram downloads by account, date and post.

## install (brave / chrome / edge)

> [!IMPORTANT]
> **YouTube downloads need `yt-dlp`** and the small helper that connects it to unigrb. Everything else works without it. See [youtube / yt-dlp helper](#youtube--yt-dlp-helper-optional) below for the one-time setup.

1. Open `brave://extensions` (or `chrome://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder. The `key` in `manifest.json` keeps the extension ID fixed (`ifngahlaebgempilfomgonfedmpenfgb`), which the yt-dlp helper needs.
4. Pin the extension. The badge shows how many videos the current tab has.

After editing the code, click the reload icon on the extension card, then reload the tabs you want to use it on.

## install (firefox 140+)

> [!IMPORTANT]
> **YouTube downloads need `yt-dlp`** and the small helper that connects it to unigrb. Everything else works without it. See [youtube / yt-dlp helper](#youtube--yt-dlp-helper-optional) below for the one-time setup.

Firefox only keeps extensions that Mozilla has signed.

1. Build the package: `python3 tools/build.py`, which writes `dist/unigrb-<version>-firefox.zip`.
2. Sign it privately: on [addons.mozilla.org/developers](https://addons.mozilla.org/developers/), choose **Submit a New Add-on → On your own** and upload the zip. It isn't listed anywhere. Download the signed `.xpi` when it's ready.
3. Open the `.xpi` in Firefox (or drag it onto a Firefox window) to install it.
4. If the popup asks for access to all websites, click **allow**.

For quick testing without signing: `about:debugging` → This Firefox → **Load Temporary Add-on** → pick the zip. It's removed when Firefox restarts.

New version: bump `version` in `manifest.json`, rebuild, and upload it to the same add-on on AMO.

## privacy

unigrb collects nothing and sends nothing to the developer or any other server. Everything stays in your browser and on your machine:

- the found-media list lives in the browser's session storage and is cleared when the tab navigates or closes
- the download history and your settings live in the extension's local storage on your machine, and you can clear the history anytime in settings
- downloads go straight from the site to your Downloads folder
- the yt-dlp helper runs locally; it only contacts the site of the video you asked it to download

The Firefox package declares `data_collection_permissions: none`.

## how it finds videos

| Method | Catches |
| --- | --- |
| Reads the page's JSON (fetch/XHR responses + embedded `<script>` data) | Instagram/Threads `video_versions` (full MP4 with audio, highest resolution), Facebook `playable_url_quality_hd`, X `variants` (highest bitrate), JSON-LD `VideoObject`, any `.mp4/.webm/.m3u8/...` URL |
| Watches network responses | Direct video files played by `<video>`, HLS (`.m3u8`) and DASH (`.mpd`) playlists |
| Scans the DOM | `<video src>`, `<source>`, `og:video` meta tags |

HLS streams open a downloader tab that fetches all segments (6 at a time), decrypts AES-128 if needed, and saves one `.ts` file (or `.mp4` for fMP4 streams). If the stream keeps audio separate, it saves a second audio file and shows the `ffmpeg` command to merge them.

## youtube / yt-dlp helper (optional)

**Do you need it?** Only for YouTube, and for the fallback button on sites where unigrb finds nothing. Everything else (Instagram, Threads, Facebook, X, direct video files, HLS streams, pictures) works without it, right in the browser.

| | without the helper | with the helper |
|---|---|---|
| instagram, threads, facebook, x, video files, streams | ✅ | ✅ |
| youtube | shows up in the list, but can't download | ✅ |
| other sites where nothing is found | — | ✅ via **no results? yt-dlp this page** |

Why YouTube needs it: YouTube doesn't give the browser plain video files (SABR streaming, signed URLs, tokens), so unigrb hands those videos to `yt-dlp` on your machine through "native messaging". Settings shows whether the helper is installed.

Setup (once):

1. Install `yt-dlp`, `ffmpeg` and `deno` (Arch/CachyOS: `sudo pacman -S yt-dlp ffmpeg deno`). Keep `yt-dlp` updated; YouTube breaks old versions.
2. Run `native/install.sh`. It registers `native/unigrb_host.py` for Brave, Chrome, Chromium, Vivaldi, Edge, Firefox, LibreWolf and Floorp. Run it again if you move this folder or install another browser.
3. Restart the browser.

Then:

- **YouTube:** you don't need any extra button. Open a video, short, live stream or a page with an embedded YouTube player, and the video shows up in the list like any other. Pick a quality (best, 4k…360p, mp3, m4a) and press download. Progress shows in the popup. Files go to `Downloads/YouTube/<title> [<id>]_1080p.mp4`.
- **no results? yt-dlp this page** (popup header) is only a fallback: it sends the current tab's URL to yt-dlp. Use it when the list stays empty, or only shows something unigrb can't download itself (DASH, etc.), on any site yt-dlp supports. Files go to `Downloads/yt-dlp/`.
- If yt-dlp says a video needs sign-in (age-restricted, private, members-only), the helper retries once with your browser's cookies (`--cookies-from-browser`, using whichever browser you're in).
- The helper uses the newest `yt-dlp` it finds in `/usr/bin`, `/usr/local/bin` or `~/.local/bin`, and only opens files inside your Downloads folder.

## history and settings

- After a download, the button turns into **saved ✓**. Click it to open the file. Next to it: the folder icon shows it in its folder, ↻ downloads it again (for YouTube/yt-dlp items in the quality picked in the dropdown). Filenames end in the resolution, e.g. `_1080p`.
- When you download something again, unigrb asks whether to **replace** the version you already have (e.g. the 480p file) or **keep both**. Tick "remember my decision" to stop the question; change it later in settings.
- The ⚙ button in the popup opens **settings**:
  - **language**: automatic (your browser's language) or any of the 13 languages
  - **when downloading again**: ask every time, replace the old file, or keep both
  - **yt-dlp helper**: whether the helper is installed and which yt-dlp version it uses
  - **download history**: everything you downloaded with unigrb, newest first. Open a file or its folder, remove single entries with ×, or clear the whole history (click twice). Removing entries never deletes your files.
- History and settings stay in the browser's local extension storage and never leave your machine.

## order and preview

- The list shows what's **on screen right now** first (green dot, red edge), top to bottom. After that comes everything else, by when it was last on screen. Items that were loaded but never scrolled into view come last.
  - Instagram/Threads: tracks the visible post/reel links and the post, reel or story open in the address bar.
  - Other sites: tracks visible `<video>` elements and whatever the player is requesting.
- Click a thumbnail or title to open the **preview tab**: player or image, ←/→ (or the strip at the bottom) to go through the list, Space to play/pause, D to download. Photos fit the window; click a large photo to see it at full resolution and scroll around (click or Esc to fit it again). The popup reuses an open preview tab.

## instagram tips

- Log in with any account that can see the profile (a public old account is visible to anyone who is logged in).
- **Bulk:** open the profile and scroll down; every post that loads is collected. Then use **Download all**. Files go to `Downloads/Instagram/<username>/<date>_<postcode>[_<n>].mp4`.
- If some videos show up only as photos (cover image) in the grid data, open the post/reel itself and it appears.
- Instagram's links expire after a few hours. Download soon, and reload the page if a download fails.
- The Photos tab lists the photos too, in case you want to archive the whole account.

## limits

- No DRM (Netflix, Spotify, most paid streaming): impossible by design.
- No DASH (`.mpd`) muxing; copy the URL into `yt-dlp` or `ffmpeg`.
- HLS downloads are assembled in memory, so very long streams (several GB) can run out of memory.
- Pages that were open before the extension was installed or reloaded need a reload.

## files

- `manifest.json`: permissions and scripts
- `extractor.js`: runs in the page (MAIN world), parses JSON and DOM for media URLs
- `relay.js`: forwards findings to the service worker
- `background.js`: per-tab list (kept in `storage.session`), network sniffing, file naming, downloads
- `popup.*`: the list UI
- `viewer.*`: the preview tab
- `common.js`: helpers shared by the pages (icons, labels, open/show downloads)
- `i18n.js`: all interface text in 13 languages
- `settings.*`: the settings page (language, helper status, download history)
- `native/`: the yt-dlp helper and its installer
- `tools/build.py`: builds the Firefox and Chromium upload zips into `dist/`
- `hls.*`: HLS segment downloader

## translations

All text lives in `i18n.js`, English first. To add a language, copy the `en` block, translate the values (keep the `{placeholders}`), and add its name to `NAMES`. Missing keys fall back to English.

## license

MIT. Icons adapted from [Lucide](https://lucide.dev) (ISC license).
