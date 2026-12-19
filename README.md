<p align="center"><img src="icons/icon128.png" width="96" alt="unigrb logo"></p>

<h1 align="center">unigrb</h1>

<p align="center">universal video and picture grabber for chromium / brave</p>


unigrb is a small, dependency-free Chromium extension (Manifest V3) that finds videos on any page and downloads them, including **Instagram** (posts, reels, carousels, stories/highlights), **Threads**, **Facebook** and **X**, plus **YouTube** and 1000+ other sites through a small local `yt-dlp` helper.

## install (brave / chrome / edge)

1. Open `brave://extensions` (or `chrome://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder. The `key` in `manifest.json` keeps the extension ID fixed (`ifngahlaebgempilfomgonfedmpenfgb`), which the yt-dlp helper needs.
4. Pin the extension. The badge shows how many videos the current tab has.

After editing the code, click the reload icon on the extension card, then reload the tabs you want to use it on.

## how it finds videos

| Method | Catches |
| --- | --- |
| Reads the page's JSON (fetch/XHR responses + embedded `<script>` data) | Instagram/Threads `video_versions` (full MP4 with audio, highest resolution), Facebook `playable_url_quality_hd`, X `variants` (highest bitrate), JSON-LD `VideoObject`, any `.mp4/.webm/.m3u8/...` URL |
| Watches network responses | Direct video files played by `<video>`, HLS (`.m3u8`) and DASH (`.mpd`) playlists |
| Scans the DOM | `<video src>`, `<source>`, `og:video` meta tags |

HLS streams open a downloader tab that fetches all segments (6 at a time), decrypts AES-128 if needed, and saves one `.ts` file (or `.mp4` for fMP4 streams). If the stream keeps audio separate, it saves a second audio file and shows the `ffmpeg` command to merge them.

## youtube / yt-dlp helper

YouTube doesn't give the browser plain video files (SABR streaming, signed URLs, tokens), so the extension hands those videos to `yt-dlp` on your machine through Chrome "native messaging".

Setup (once):

1. Install `yt-dlp`, `ffmpeg` and `deno` (Arch/CachyOS: `sudo pacman -S yt-dlp ffmpeg deno`). Keep `yt-dlp` updated; YouTube breaks old versions.
2. Run `native/install.sh`. It registers `native/unigrb_host.py` for Brave, Chrome and Chromium. Run it again if you move this folder.
3. Restart Brave.

Then:

- On a YouTube video, short, live stream or embedded YouTube player, the video shows up in the list. Pick a quality (Best, 4K…360p, MP3, M4A) and press Download. Progress shows in the popup, and 📂 opens the folder. Files go to `Downloads/YouTube/<title> [<id>].mp4`.
- **yt-dlp this page** (popup header) sends the current tab's URL to yt-dlp. Use it for any site yt-dlp supports, including ones where the extension's own detection doesn't work (DASH streams, etc.). Files go to `Downloads/yt-dlp/`.
- If yt-dlp says a video needs sign-in (age-restricted, private, members-only), the helper retries once with `--cookies-from-browser brave`.
- The helper uses the newest `yt-dlp` it finds in `/usr/bin`, `/usr/local/bin` or `~/.local/bin`.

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
- `common.js`: helpers shared by popup and viewer
- `native/`: the yt-dlp helper and its installer
- `hls.*`: HLS segment downloader

License: MIT
