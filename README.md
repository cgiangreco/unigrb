<p align="center"><img src="icons/icon128.png" width="96" alt="unigrb logo"></p>

<h1 align="center">unigrb</h1>

<p align="center"><i>video &amp; picture grabber</i></p>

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
- 🌐 **universal.** threads, facebook, x, direct video files and hls streams out of the box. with `yt-dlp` installed also youtube and 1000+ other sites. one extension instead of five.
- 🪶 **tiny and dependency-free.** a handful of files you can read in an afternoon.
- 🌍 **speaks your language.** english, deutsch, français, español, italiano, português, nederlands, polski, türkçe, русский, 日本語, 中文, 한국어, العربية.

## what it does

unigrb is a Manifest V3 browser extension for Chromium browsers and Firefox. It finds the videos and pictures on any page and downloads them, including **Instagram** (posts, reels, carousels, stories/highlights), **Threads**, **Facebook** and **X**, plus **YouTube** and 1000+ other sites with `yt-dlp` installed on your computer. It can also download **just a part of a video** (start and end time), has a preview tab, puts what's on your screen right now at the top of the list, and names Instagram downloads by account, date and post. On other sites the Photos tab lists the page's large pictures (no icons or avatars), in full size where the site has it: X originals, gallery links to the big file, the largest `srcset` size.

## install (brave / chrome / edge / vivaldi)

> [!IMPORTANT]
> **YouTube downloads need `yt-dlp`** installed on your computer. Everything else works without it. See [youtube / yt-dlp](#youtube--yt-dlp).

1. Download `unigrb-<version>-chromium.zip` from the [latest release](https://github.com/cgiangreco/unigrb/releases/latest) and unzip it into a folder you'll keep (the browser loads it from there).
2. Open `brave://extensions` (or `chrome://extensions`) and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the unzipped folder.
4. Pin the extension. The badge shows how many videos the current tab has.

Chromium browsers don't update unpacked extensions automatically. To update, unzip the new version over the old folder and click the reload icon on the extension card. Your history and settings stay. To hear about new versions, use **Watch → Custom → Releases** on this repo.

## install (firefox 140+)

> [!IMPORTANT]
> **YouTube downloads need `yt-dlp`** installed on your computer. Everything else works without it. See [youtube / yt-dlp](#youtube--yt-dlp).

1. Download `unigrb-<version>-firefox.xpi` from the [latest release](https://github.com/cgiangreco/unigrb/releases/latest).
2. Open it in Firefox (or drag it onto a Firefox window) and confirm.
3. If the popup asks for access to all websites, click **allow**.

The `.xpi` is signed by Mozilla, so it installs in normal Firefox, and from 1.0.0 on it updates itself within a day of a new release. It isn't listed on the add-ons site; you only get it here.

## youtube / yt-dlp

YouTube doesn't give the browser plain video files, so unigrb uses [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) for YouTube. The same goes for **no results? yt-dlp this page**, a fallback for any other site where unigrb finds nothing. yt-dlp can't run a page's video player, so if unigrb spotted a stream on the page, the button hands yt-dlp that stream instead of the page address. Everything else downloads right in the browser.

**Install yt-dlp, ffmpeg and deno** (yt-dlp needs deno for YouTube):

| system | command |
|---|---|
| Arch, CachyOS, Manjaro | `sudo pacman -S yt-dlp ffmpeg deno` |
| Fedora | `sudo dnf install yt-dlp ffmpeg-free` |
| Debian, Ubuntu, Mint | `sudo apt install pipx ffmpeg && pipx install yt-dlp` |
| openSUSE | `sudo zypper install yt-dlp ffmpeg` |
| Windows (PowerShell) | `winget install yt-dlp.yt-dlp; winget install Gyan.FFmpeg; winget install DenoLand.Deno` |
| macOS | `brew install yt-dlp ffmpeg deno` |

If deno isn't in your distro's packages: `curl -fsSL https://deno.land/install.sh | sh`. Keep yt-dlp up to date, because YouTube breaks old versions. (The Debian/Ubuntu `apt` package is usually too old, hence pipx.)

That's all you need: on YouTube the button says **copy command**. Paste it into a terminal and the video downloads in the quality you picked, into the terminal's current folder.

### optional: the helper (linux)

For tech-savvy users who want YouTube to download right in the popup: with the helper you get a progress bar, **saved ✓** to open the file, the download history and replace/keep both, just like other sites. Files go to `Downloads/YouTube/` (or `Downloads/yt-dlp/`).

The helper isn't in the extension zips: get it from the repo (clone it, or **Source code (zip)** on the release page) and keep that folder. Run `native/install.sh` once, then restart the browser. It registers a small Python script (`native/unigrb_host.py`) that connects the extension to yt-dlp, for Brave, Chrome, Chromium, Vivaldi, Edge, Firefox, LibreWolf and Floorp. Run it again if you move the folder. Settings shows whether it's connected. The helper only runs on Linux for now.

- If YouTube asks to sign in ("confirm you're not a bot", age-restricted, private, members-only), it retries once with the cookies of the browser profile unigrb runs in, so being logged in to YouTube there helps.
- Several YouTube downloads run one after another, not all at once, so YouTube doesn't flag them as a bot.
- Downloads [only a part of a video](#only-a-part-of-a-video) when you set a start and end. If an older helper is installed, the popup says so: update the folder you installed it from (`git pull`, or the new source zip), no need to run `install.sh` again unless the folder moved.
- Streams and video files without a thumbnail get one frame as thumbnail through `ffmpeg` (if installed), unless the page has its own thumbnail for the video.
- It uses the newest yt-dlp it finds (`/usr/bin`, `/usr/local/bin`, `~/.local/bin`) and only opens or deletes files inside your Downloads folder.

## privacy

unigrb collects nothing and sends nothing to the developer or any other server. Everything stays in your browser and on your machine:

- the found-media list lives in the browser's session storage and is cleared when the tab navigates or closes
- the download history and your settings live in the extension's local storage on your machine, and you can clear the history anytime in settings
- downloads from private windows stay out of the history: unigrb only remembers them until the browser closes (Firefox also keeps them out of its own download list)
- downloads go straight from the site to your Downloads folder
- the yt-dlp helper runs locally; it only contacts the site of the video you asked it to download

The Firefox package declares `data_collection_permissions: none`.

## how it finds videos

| Method | Catches |
| --- | --- |
| Reads the page's JSON (fetch/XHR responses + embedded `<script>` data) | Instagram/Threads `video_versions` (full MP4 with audio, highest resolution), Facebook `playable_url_quality_hd`, X `variants` (highest bitrate), JSON-LD `VideoObject`, any `.mp4/.webm/.m3u8/...` URL |
| Watches network responses | Direct video files played by `<video>`, HLS (`.m3u8`) and DASH (`.mpd`) playlists |
| Scans the DOM | `<video src>`, `<source>`, `og:video` meta tags |
| Recognises HLS playlists by their content (`#EXTM3U`) as the page's player loads them | streams in players like hls.js, video.js or shaka, even when the playlist address has no `.m3u8` and the server sends it as plain text |

Streams in embedded players often only load when the request comes from the player's frame, so unigrb remembers which frame loaded them and the downloader sends that along.

With the yt-dlp helper installed, streams go to yt-dlp: no extra tab, progress in the popup, one `.mp4` in `Downloads/Streams/` even when sound and picture come separately. Without the helper, HLS streams open a downloader tab that fetches all segments (6 at a time), decrypts AES-128 if needed, and saves one `.ts` file (or `.mp4` for fMP4 streams). If the stream keeps audio separate, it saves a second audio file and shows the `ffmpeg` command to merge them.

Some sites only give a file when the request comes from their own page, or answer a plain download with their web page. unigrb checks each new video entry the way a download would ask for it: entries that only give a web page move to a folded group at the bottom of the list. Files that need the page as referrer go through yt-dlp when the helper is installed (`Downloads/yt-dlp/`), otherwise through a small download tab that fetches the file itself. Live streams (no end) are left out.

## history and settings

- **Several files at once** (download all or picked items): unigrb asks whether to save them **one by one** or as **one zip**. The zip keeps the same folders as normal downloads (`Instagram/username/…`). Tick "remember my decision" or set it in settings. If your browser asks where to save each file, one by one shows those dialogs one after another (the zip needs only one). YouTube items never go through the browser's downloads: yt-dlp saves them directly, so they're never zipped and never get a dialog.
- **Pick several:** the list-check icon next to **download all** adds checkboxes. Tick what you want (shift-click selects a range, **all** / **none** toggles everything), then press **download n selected**. Like **download all**, this includes streams (each opens its stream tab) and YouTube items (in the quality picked in the dropdown).
- After a download, the button turns into **saved ✓**. Click it to open the file. Next to it: the folder icon shows it in its folder, ↻ downloads it again (for YouTube/yt-dlp items in the quality picked in the dropdown). Filenames end in the resolution, e.g. `_1080p`.
- When you download something again, unigrb asks whether to **replace** the version you already have (e.g. the 480p file) or **keep both**. Tick "remember my decision" to stop the question; change it later in settings.
- The ⚙ button in the popup opens **settings**:
  - **language**: automatic (your browser's language) or any of the 14 languages
  - **when downloading again**: ask every time, replace the old file, or keep both
  - **experimental: moving thumbnails from the site's preview clips** (off by default): short silent clips such as hover previews play as the thumbnail of the matching video
  - **when downloading several files**: ask every time, one zip file, or one by one
  - **yt-dlp helper**: whether the helper is installed and which yt-dlp version it uses
  - **download history**: everything you downloaded with unigrb, newest first. Open a file or its folder, remove single entries with ×, or clear the whole history (click twice). Removing entries never deletes your files.
- History and settings stay in the browser's local extension storage and never leave your machine.

## order and preview

- The list shows what's **on screen right now** first (green dot, red edge), top to bottom. After that comes everything else, by when it was last on screen. Items that were loaded but never scrolled into view come last.
  - Instagram/Threads: tracks the visible post/reel links and the post, reel or story open in the address bar.
  - Other sites: tracks visible `<video>` elements and whatever the player is requesting.
- Click a thumbnail or title to open the **preview tab**: player or image, ←/→ (or the strip at the bottom) to go through the list, Space to play/pause, D to download. Photos fit the window; click a large photo to see it at full resolution and scroll around (click or Esc to fit it again). The popup reuses an open preview tab.

## only a part of a video

Each video in the list has a **✂ full video** button. Click it and it turns into two fields, filled with `0:00` and the video's length (shown next to them too). Set the start and the end, then download. You can type times (`1:30`, `1:02:03` or seconds like `90`) or step them like a number field: ▲▼ (hold to repeat), ↑/↓ for ±1 second, Shift for ±10 seconds, PageUp/PageDown for ±1 minute. An empty end means the end of the video. Click ✂ again to go back to the full video. Enter downloads, Esc closes the fields.

- Works for YouTube and the 1000+ yt-dlp sites, and with the helper also for video files and streams on any site.
- yt-dlp does the cutting; it needs `ffmpeg`. By default it cuts **fast**: the part is copied as it is, about as quick as a normal download, but it can start a few seconds before your start time (a video can only be cut cleanly at certain frames). Settings → **cutting parts of a video** → **exact** cuts on the exact times instead; that re-encodes the part, so it takes longer.
- The file gets the times in its name, like `title [1m30s-2m45s]_1080p.mp4`, so it never replaces the full video.
- Without the helper, YouTube's **copy command** includes the part (`--download-sections`).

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
- `i18n.js`: all interface text in 14 languages
- `zip.*`: the zip download page (fetches the files, writes the zip itself, no library)
- `page.css`: styles for the full-tab pages
- `settings.*`: the settings page (language, helper status, download history)
- `native/`: the yt-dlp helper and its installer
- `tools/build.py`: builds the Firefox and Chromium upload zips into `dist/`
- `hls.*`: HLS segment downloader

## development

- **Brave / Chrome:** load this repo folder with **Load unpacked**. The `key` in `manifest.json` keeps the extension ID fixed (`ifngahlaebgempilfomgonfedmpenfgb`), which the helper needs. After editing, reload the extension card and the tabs you test on.
- **Firefox:** `about:debugging` → This Firefox → **Load Temporary Add-on** → pick `dist/unigrb-<version>-firefox.zip`. It's removed when Firefox restarts.
- **Release:** bump `version` in `manifest.json`, run `python3 tools/build.py`, upload the Firefox zip to the add-on on [addons.mozilla.org/developers](https://addons.mozilla.org/developers/) (distribution: **On your own**) to get the signed `.xpi`, then attach the Chromium zip and the `.xpi` (named `unigrb-<version>.xpi`) to a GitHub release tagged `v<version>`. Last, run `python3 tools/build.py --release` and push `updates.json`: installed Firefox copies update themselves from it within a day.

## translations

All text lives in `i18n.js`, English first. To add a language, copy the `en` block, translate the values (keep the `{placeholders}`), and add its name to `NAMES` (right-to-left languages also go in `RTL`). Missing keys fall back to English.

## license

MIT. Icons adapted from [Lucide](https://lucide.dev) (ISC license).
