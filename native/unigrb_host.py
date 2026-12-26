#!/usr/bin/env python3
"""Native messaging host for the unigrb extension.

The browser starts this script and talks to it over stdin/stdout (4-byte length
+ JSON). It runs yt-dlp to download YouTube (or any yt-dlp supported) videos
and streams progress back. Only standard library.

Commands (from the extension):
  {"cmd": "ping"}                                    -> {"type": "pong", ...}
  {"cmd": "download", "job": id, "url": u, "quality": q, "folder": name,
   "section": {"start": s, "end": e, "exact": b}}  section (optional): only that part, in seconds
                                                     (end null = to the end); needs ffmpeg. exact: cut
                                                     on the exact times (re-encodes), else fast
                                                     -> progress / done / error messages
  {"cmd": "cancel", "job": id}
  {"cmd": "open", "path": p, "req": n}              opens a downloaded file -> {"type": "reply", ...}
  {"cmd": "reveal", "path": p, "req": n}            opens its folder in the file manager
  {"cmd": "thumb", "url": u, "referer": r, "req": n}  one JPEG frame via ffmpeg -> {"type": "reply", "thumb": dataurl}
"""

import base64
import glob
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time

HOME = os.path.expanduser("~")
EXTRA_PATH = [
    "/usr/bin", "/usr/local/bin", "/bin",
    os.path.join(HOME, ".local", "bin"), os.path.join(HOME, ".deno", "bin"),
]
ENV = dict(os.environ)
ENV["PATH"] = os.pathsep.join([p for p in ENV.get("PATH", "").split(os.pathsep) if p] + EXTRA_PATH)
ENV["PYTHONUNBUFFERED"] = "1"

BROWSERS = {"brave", "chrome", "chromium", "edge", "vivaldi", "opera", "firefox"}
QUALITIES = {"best", "2160", "1440", "1080", "720", "480", "360", "mp3", "m4a"}
FOLDER_RE = re.compile(r"^[\w .()-]{1,40}$")
NEEDS_COOKIES = re.compile(r"sign in|log ?in|cookies|age-restricted|confirm your age|private video|members-only", re.I)

out_lock = threading.Lock()
# One yt-dlp download at a time: several at once from one address trips YouTube's
# "confirm you're not a bot" check.
run_slot = threading.Semaphore(1)
cancelled = set()  # jobs cancelled while still waiting for their turn
closing = threading.Event()  # the browser side went away: stop everything

CHROME_EXT_ID = "ifngahlaebgempilfomgonfedmpenfgb"  # pinned by "key" in manifest.json
CHROMIUM_DIRS = {  # config folder -> yt-dlp browser name (decides the cookie keyring)
    "BraveSoftware": "brave", "google-chrome": "chrome", "chromium": "chromium",
    "vivaldi": "vivaldi", "microsoft-edge": "edge", "opera": "opera",
}


def cookie_source(browser):
    """--cookies-from-browser value for the profile unigrb runs in.

    "brave" alone means the default Brave profile; Brave Origin/Nightly/Beta, extra
    profiles and so on live elsewhere. The profile with unigrb's storage folder that
    changed last is the one in use.
    """
    if browser == "firefox":
        return "firefox"
    base = os.path.join(HOME, ".config")
    best = None
    for top, name in CHROMIUM_DIRS.items():
        for store in glob.glob(os.path.join(base, top + "*", "*", "*", "Local Extension Settings", CHROME_EXT_ID)) + \
                glob.glob(os.path.join(base, top + "*", "*", "Local Extension Settings", CHROME_EXT_ID)):
            try:
                mtime = max([os.path.getmtime(os.path.join(store, f)) for f in os.listdir(store)] or [os.path.getmtime(store)])
            except OSError:
                continue
            profile = os.path.dirname(os.path.dirname(store))
            if not best or mtime > best[0]:
                best = (mtime, name, profile)
    return f"{best[1]}:{best[2]}" if best else browser
jobs = {}  # job id -> subprocess.Popen
threads = []


def send(obj):
    data = json.dumps(obj).encode("utf-8")
    with out_lock:
        try:
            sys.stdout.buffer.write(struct.pack("=I", len(data)))
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        except (BrokenPipeError, OSError):
            pass  # browser side went away; downloads keep running


def read():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (n,) = struct.unpack("=I", raw)
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))


def version_of(path):
    try:
        r = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=20, env=ENV)
        return r.stdout.strip() if r.returncode == 0 else None
    except Exception:
        return None


_ytdlp = None


def find_ytdlp():
    """Pick the newest yt-dlp on the system (several copies can exist)."""
    global _ytdlp
    if _ytdlp:
        return _ytdlp
    candidates = []
    for p in [shutil.which("yt-dlp", path=ENV["PATH"])] + [os.path.join(d, "yt-dlp") for d in EXTRA_PATH]:
        if p and os.access(p, os.X_OK) and os.path.realpath(p) not in [os.path.realpath(c) for c, _ in candidates]:
            v = version_of(p)
            if v:
                candidates.append((p, v))
    if candidates:
        _ytdlp = max(candidates, key=lambda c: [int(x) if x.isdigit() else 0 for x in c[1].split(".")])
    return _ytdlp


def download_dir():
    try:
        d = subprocess.run(["xdg-user-dir", "DOWNLOAD"], capture_output=True, text=True, timeout=5).stdout.strip()
        if d and os.path.isdir(d) and d != HOME:
            return d
    except Exception:
        pass
    return os.path.join(HOME, "Downloads")


def build_args(ytdlp, url, quality, outdir, cookies, browser, token, extra):
    args = [
        ytdlp, "--no-playlist", "--newline", "--no-colors", "--progress",
        "--progress-template", "download:VGPROG %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
        "--print", "after_move:VGFILE %(filepath)s",
        "--print", "after_move:VGRES %(width)s %(height)s",
        # Each job downloads under its own temporary name, so yt-dlp never skips a
        # file that already exists; final_name() renames it afterwards.
        "-o", os.path.join(outdir, (extra.get("name") or "%(title).150B [%(id)s]")
                           + (f" [{section_tag(extra['section'])}]" if extra.get("section") else "")
                           + f".unigrb-{token}.%(ext)s"),
        "--embed-metadata",
        "--force-overwrites",
    ]
    if quality == "mp3":
        args += ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0"]
    elif quality == "m4a":
        args += ["-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a"]
    elif quality == "best":
        args += ["-f", "bv*+ba/b", "--merge-output-format", "mp4"]
    else:
        # -S res:N prefers the best stream whose *smaller* side is <= N, so a
        # vertical 1080x1920 short counts as 1080p (a height filter would not).
        args += ["-f", "bv*+ba/b", "-S", f"res:{int(quality)}", "--merge-output-format", "mp4"]
    if extra.get("section"):
        # Only that part. Fast: copied as it is, so it starts at the keyframe before the
        # start (can be seconds early, or begin with a frozen picture). Exact: cut on the
        # times, which re-encodes the part.
        start, end = extra["section"]
        args += ["--download-sections", f"*{start:g}-{'inf' if end is None else format(end, 'g')}",
                 # --print makes yt-dlp quiet, and that silences ffmpeg, whose progress
                 # lines are the only progress there is for a part.
                 "--no-quiet"]
        if extra.get("exact"):
            args += ["--force-keyframes-at-cuts"]
    if cookies:
        args += ["--cookies-from-browser", cookie_source(browser)]
    if extra.get("referer"):
        # A stream found inside a page or embedded player: its server checks where the
        # request comes from.
        ref = extra["referer"]
        args += ["--referer", ref, "--add-header", "Origin:" + re.match(r"^https?://[^/]+", ref).group(0)]
    args += ["--", url]
    return args


def clock(t):
    """Seconds as a file-name-safe time: 65 -> 1m05s, 3723 -> 1h02m03s, 7.5 -> 0m07.5s."""
    h, rest = divmod(t, 3600)
    m, sec = divmod(rest, 60)
    sec_s = f"{sec:02.0f}" if sec == int(sec) else f"{sec:04.1f}"
    return (f"{int(h)}h{int(m):02d}m" if h else f"{int(m)}m") + sec_s + "s"


def section_tag(section):
    start, end = section
    return clock(start) + "-" + ("end" if end is None else clock(end))


def parse_section(raw):
    """{"start": s, "end": e} -> (start, end or None), or None when invalid or the whole video."""
    if not isinstance(raw, dict):
        return None
    try:
        start = float(raw.get("start") or 0)
        end = None if raw.get("end") in (None, "") else float(raw["end"])
    except (TypeError, ValueError):
        return None
    if start < 0 or start > 1e6 or (end is not None and (end <= start or end > 1e6)):
        return None
    if start == 0 and end is None:
        return None
    return (start, end)


def is_web_page(path):
    """True for an HTML page saved instead of a video."""
    if not path or not os.path.isfile(path):
        return False
    if os.path.splitext(path)[1].lower() in (".html", ".htm", ".php", ".asp", ".aspx", ".xhtml"):
        return True
    try:
        with open(path, "rb") as fh:
            head = fh.read(512).lstrip().lower()
        return head.startswith(b"<!doctype html") or head.startswith(b"<html")
    except OSError:
        return False


def output_name(title):
    """A page title as a yt-dlp output name (literal: % doubled, no path characters)."""
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", str(title or ""))
    name = re.sub(r"\s+", " ", name).strip()[:150]
    return name.replace("%", "%%") if name else ""


def final_name(path, token, width, height, conflict):
    """Title [id].unigrb-<job>.mp4 -> Title [id]_1080p.mp4 (smaller side: 1080x1920 -> 1080p).

    If that name is taken: conflict "replace" overwrites it, "keep" picks "... (2).mp4".
    """
    if not path or not os.path.isfile(path):
        return path
    root, ext = os.path.splitext(path)
    root = root.replace(f".unigrb-{token}", "")
    if width.isdigit() and height.isdigit():
        root += f"_{min(int(width), int(height))}p"
    target = root + ext
    n = 2
    while conflict != "replace" and os.path.exists(target):
        target = f"{root} ({n}){ext}"
        n += 1
    try:
        os.replace(path, target)
        return target
    except OSError:
        return path


def run_job(job, url, quality, folder, browser, conflict, extra):
    found = find_ytdlp()
    if not found:
        send({"type": "error", "job": job, "error": "yt-dlp was not found. install it (e.g. sudo pacman -S yt-dlp)."})
        return
    outdir = os.path.join(download_dir(), folder)
    token = re.sub(r"[^A-Za-z0-9]", "", job)[:24] or "job"
    os.makedirs(outdir, exist_ok=True)
    send({"type": "progress", "job": job, "stage": "queued"})
    with run_slot:
        if job in cancelled or closing.is_set():
            cancelled.discard(job)
            send({"type": "cancelled", "job": job})
            return
        run_attempts(job, found, url, quality, outdir, browser, conflict, token, extra)


def job_files(outdir, token):
    return glob.glob(os.path.join(glob.escape(outdir), f"*.unigrb-{token}.*"))


def finished_file(outdir, token):
    """The job's complete output, if yt-dlp got that far (no pieces still being written)."""
    files = job_files(outdir, token)
    if any(re.search(r"\.(part|ytdl|temp)$|\.part-Frag|\.f\d+\.\w+$", f) for f in files):
        return None
    done = [f for f in files if re.search(r"\.(mp4|mkv|webm|mov|m4a|mp3|opus|ts)$", f)]
    return max(done, key=os.path.getsize) if done else None


def remove_pieces(outdir, token):
    """After a cancel or failure: delete the half-written pieces of this job."""
    for f in job_files(outdir, token):
        try:
            os.remove(f)
        except OSError:
            pass


# ffmpeg's own progress line, when yt-dlp lets ffmpeg download (parts of a video):
# "frame=  950 fps=... size=  3072KiB time=00:00:38.20 bitrate=... speed=3.05x"
FFMPEG_PROGRESS = re.compile(r"\btime=(\d+):(\d\d):(\d\d(?:\.\d+)?)")
FFMPEG_SPEED = re.compile(r"\bspeed=\s*([\d.]+(?:e[+-]?\d+)?)x")


def run_attempts(job, found, url, quality, outdir, browser, conflict, token, extra):
    section = extra.get("section")
    part_len = (section[1] - section[0]) if section and section[1] is not None else None
    for cookies in (False, True):
        last_error = ""
        file = None
        res = ("", "")
        last_sent = 0.0
        p = subprocess.Popen(
            build_args(found[0], url, quality, outdir, cookies, browser, token, extra),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
            env=ENV, start_new_session=True,
        )
        jobs[job] = p
        send({"type": "progress", "job": job, "stage": "starting" if not cookies else "cookies"})
        for line in p.stdout:
            line = line.rstrip()
            if line.startswith("VGPROG "):
                pct, speed, eta = (line[7:].split("|") + ["", "", ""])[:3]
                now = time.monotonic()
                if now - last_sent > 0.4:
                    last_sent = now
                    try:
                        percent = float(pct.strip().rstrip("%"))
                    except ValueError:
                        percent = None
                    send({"type": "progress", "job": job, "stage": "downloading",
                          "percent": percent, "speed": speed.strip(), "eta": eta.strip()})
            elif section and ("size=" in line or "frame=" in line) and FFMPEG_PROGRESS.search(line):
                # A part: yt-dlp's own progress only comes at the end, ffmpeg's all along.
                m = FFMPEG_PROGRESS.search(line)
                done = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                now = time.monotonic()
                if now - last_sent > 0.4:
                    last_sent = now
                    sp = FFMPEG_SPEED.search(line)
                    v = float(sp.group(1)) if sp else 0
                    speed = (f"{v:.3g}x" if v < 100 else f"{v:.0f}x") if sp else ""
                    msg = {"type": "progress", "job": job, "stage": "downloading", "done": round(done, 1),
                           "speed": speed, "eta": ""}
                    if part_len:
                        msg["percent"] = min(99.0, done / part_len * 100)
                    send(msg)
            elif line.startswith("VGFILE "):
                file = line[7:]
            elif line.startswith("VGRES "):
                res = tuple((line[6:].split() + ["", ""])[:2])
            elif line.startswith("[Merger]") or line.startswith("[ExtractAudio]") or line.startswith("[VideoConvertor]"):
                send({"type": "progress", "job": job, "stage": "processing", "percent": 100})
            elif line.startswith("ERROR:"):
                last_error = line[6:].strip()
        code = p.wait()
        jobs.pop(job, None)
        if code in (-signal.SIGTERM, -signal.SIGINT):
            remove_pieces(outdir, token)
            send({"type": "cancelled", "job": job})
            return
        if code != 0 and finished_file(outdir, token):
            # yt-dlp failed after the video was complete (e.g. a metadata step at the
            # end): keep the video and give it its proper name.
            file, code = None, 0
        if code == 0:
            file = file if file and os.path.isfile(file) else finished_file(outdir, token)
            if quality in ("mp3", "m4a"):
                res = ("", "")
            if is_web_page(file):
                # yt-dlp found no video and saved the page itself: don't keep that.
                try:
                    os.remove(file)
                except OSError:
                    pass
                send({"type": "error", "job": job, "error": "no video found on this page (yt-dlp only got the web page)"})
                return
            file = final_name(file, token, *res, conflict)
            send({"type": "done", "job": job, "file": file, "folder": outdir})
            return
        if cookies or closing.is_set() or not NEEDS_COOKIES.search(last_error):
            break
    remove_pieces(outdir, token)
    send({"type": "error", "job": job, "error": last_error or f"yt-dlp exited with code {code}"})


def inside_downloads(path):
    """Resolve path, but only if it lies inside the Downloads folder."""
    base = os.path.realpath(download_dir())
    target = os.path.realpath(path or base)
    return target if target == base or target.startswith(base + os.sep) else None


def xdg_open(target):
    subprocess.Popen(["xdg-open", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True, env=ENV)


thumb_slots = threading.Semaphore(2)


def thumbnail(url, referer, user_agent):
    """One small JPEG frame (about 1 s in) of a stream or video file, via ffmpeg."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return {"error": "ffmpeg not found"}
    headers = ""
    if referer:
        origin = re.match(r"^https?://[^/]+", referer).group(0)
        headers = f"Referer: {referer}\r\nOrigin: {origin}\r\n"
    base = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin"]
    if headers:
        base += ["-headers", headers]
    if user_agent:
        base += ["-user_agent", user_agent]
    out = ["-frames:v", "1", "-vf", "scale=240:-2", "-q:v", "7", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"]
    with thumb_slots:
        for seek in (["-ss", "1"], []):  # very short clips: take the first frame
            try:
                r = subprocess.run(base + seek + ["-i", url] + out, capture_output=True, timeout=12, env=ENV)
            except subprocess.TimeoutExpired:
                return {"error": "timeout"}
            if r.returncode == 0 and r.stdout[:2] == b"\xff\xd8":
                data = "data:image/jpeg;base64," + base64.b64encode(r.stdout).decode("ascii")
                return {"thumb": data} if len(data) <= 40000 else {"error": "too big"}
        return {"error": (r.stderr.decode("utf-8", "replace").strip().splitlines() or ["failed"])[-1][:200]}


def open_or_reveal(path, reveal):
    """Open a downloaded file (or its folder). Returns a reply dict."""
    target = inside_downloads(path)
    if not target:
        return {"ok": False, "detail": "outside the downloads folder"}
    if not os.path.exists(target):
        return {"ok": False, "missing": True}
    if reveal and os.path.isfile(target):
        target = os.path.dirname(target)
    xdg_open(target)
    return {"ok": True}


def delete_file(path):
    """Delete an old download (when a new one replaces it). Only plain files in Downloads."""
    target = inside_downloads(path)
    if not target:
        return {"ok": False, "detail": "outside the downloads folder"}
    if not os.path.isfile(target):
        return {"ok": False, "missing": True}
    try:
        os.remove(target)
        return {"ok": True}
    except OSError as e:
        return {"ok": False, "detail": str(e)}


def main():
    while True:
        try:
            msg = read()
        except Exception as e:
            send({"type": "error", "error": f"bad message: {e}"})
            continue
        if msg is None:
            break
        cmd = msg.get("cmd")
        if cmd == "ping":
            found = find_ytdlp()
            send({"type": "pong", "req": msg.get("req"), "ytdlp": found[0] if found else None,
                  "version": found[1] if found else None, "folder": download_dir(),
                  # Understands "section" in download (only a part of the video).
                  "sections": True})
        elif cmd == "download":
            job = str(msg.get("job", ""))[:64]
            url = str(msg.get("url", ""))
            quality = msg.get("quality") if msg.get("quality") in QUALITIES else "best"
            folder = msg.get("folder") if FOLDER_RE.match(str(msg.get("folder", ""))) else "yt-dlp"
            if not job or not re.match(r"^https?://", url):
                send({"type": "error", "job": job, "error": "invalid request"})
                continue
            browser = msg.get("browser") if msg.get("browser") in BROWSERS else "brave"
            conflict = "replace" if msg.get("conflict") == "replace" else "keep"
            extra = {}
            if re.match(r"^https?://[^\s]+$", str(msg.get("referer") or "")):
                extra["referer"] = msg["referer"]
            if msg.get("title"):
                extra["name"] = output_name(msg["title"])
            if "section" in msg:
                section = parse_section(msg["section"])
                if not section:
                    send({"type": "error", "job": job, "error": "invalid part (start/end)"})
                    continue
                extra["section"] = section
                extra["exact"] = msg["section"].get("exact") is True
            t = threading.Thread(target=run_job, args=(job, url, quality, folder, browser, conflict, extra), daemon=False)
            t.start()
            threads.append(t)
        elif cmd == "cancel":
            p = jobs.get(str(msg.get("job", "")))
            if not p:
                cancelled.add(str(msg.get("job", "")))  # still waiting for its turn
            if p:
                try:
                    os.killpg(p.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        elif cmd in ("open", "reveal"):
            reply = open_or_reveal(str(msg.get("path", "")), cmd == "reveal")
            send({"type": "reply", "req": msg.get("req"), **reply})
        elif cmd == "thumb":
            url = str(msg.get("url", ""))
            referer = str(msg.get("referer") or "")
            ua = str(msg.get("ua") or "")[:400]
            req = msg.get("req")
            if not re.match(r"^https?://\S+$", url):
                send({"type": "reply", "req": req, "error": "invalid request"})
                continue
            if not re.match(r"^https?://[^\s/]+(/\S*)?$", referer):
                referer = ""
            ua = re.sub(r"[\r\n]", "", ua)
            threading.Thread(target=lambda u=url, rf=referer, a=ua, q=req: send({"type": "reply", "req": q, **thumbnail(u, rf, a)}), daemon=True).start()
        elif cmd == "delete":
            send({"type": "reply", "req": msg.get("req"), **delete_file(str(msg.get("path", "")))})
    # Browser closed the connection (browser closed, unigrb reloaded or updated): nobody
    # can see or cancel these jobs anymore, so stop them instead of letting them run on.
    closing.set()
    for p in list(jobs.values()):
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for t in threads:
        t.join()


if __name__ == "__main__":
    main()
