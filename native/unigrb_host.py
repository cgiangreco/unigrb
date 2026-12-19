#!/usr/bin/env python3
"""Native messaging host for the unigrb extension.

The browser starts this script and talks to it over stdin/stdout (4-byte length
+ JSON). It runs yt-dlp to download YouTube (or any yt-dlp supported) videos
and streams progress back. Only standard library.

Commands (from the extension):
  {"cmd": "ping"}                                    -> {"type": "pong", ...}
  {"cmd": "download", "job": id, "url": u, "quality": q, "folder": name}
                                                     -> progress / done / error messages
  {"cmd": "cancel", "job": id}
  {"cmd": "open", "path": p, "req": n}              opens a downloaded file -> {"type": "reply", ...}
  {"cmd": "reveal", "path": p, "req": n}            opens its folder in the file manager
"""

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


def build_args(ytdlp, url, quality, outdir, cookies, browser):
    args = [
        ytdlp, "--no-playlist", "--newline", "--no-colors", "--progress",
        "--progress-template", "download:VGPROG %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
        "--print", "after_move:VGFILE %(filepath)s",
        "--print", "after_move:VGRES %(width)s %(height)s",
        "-o", os.path.join(outdir, "%(title).150B [%(id)s].%(ext)s"),
        "--embed-metadata",
        # Always really download: otherwise yt-dlp skips files that already exist
        # (no progress, instant "done"), which breaks "download again".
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
    if cookies:
        args += ["--cookies-from-browser", browser]
    args += ["--", url]
    return args


def with_resolution(path, width, height):
    """Title [id].mp4 -> Title [id]_1080p.mp4, using the smaller side (1080x1920 -> 1080p)."""
    if not path or not os.path.isfile(path) or not (width.isdigit() and height.isdigit()):
        return path
    tag = f"_{min(int(width), int(height))}p"
    root, ext = os.path.splitext(path)
    if root.endswith(tag):
        return path
    target = root + tag + ext
    try:
        os.replace(path, target)  # same quality downloaded again: replace the old file
        return target
    except OSError:
        return path


def run_job(job, url, quality, folder, browser):
    found = find_ytdlp()
    if not found:
        send({"type": "error", "job": job, "error": "yt-dlp was not found. install it (e.g. sudo pacman -S yt-dlp)."})
        return
    outdir = os.path.join(download_dir(), folder)
    os.makedirs(outdir, exist_ok=True)

    for cookies in (False, True):
        last_error = ""
        file = None
        res = ("", "")
        last_sent = 0.0
        p = subprocess.Popen(
            build_args(found[0], url, quality, outdir, cookies, browser),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
            env=ENV, start_new_session=True,
        )
        jobs[job] = p
        send({"type": "progress", "job": job, "stage": "starting" if not cookies else f"retrying with {browser} cookies"})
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
        if code == 0:
            if quality not in ("mp3", "m4a"):
                file = with_resolution(file, *res)
            send({"type": "done", "job": job, "file": file, "folder": outdir})
            return
        if code in (-signal.SIGTERM, -signal.SIGINT):
            send({"type": "cancelled", "job": job})
            return
        if cookies or not NEEDS_COOKIES.search(last_error):
            break
    send({"type": "error", "job": job, "error": last_error or f"yt-dlp exited with code {code}"})


def inside_downloads(path):
    """Resolve path, but only if it lies inside the Downloads folder."""
    base = os.path.realpath(download_dir())
    target = os.path.realpath(path or base)
    return target if target == base or target.startswith(base + os.sep) else None


def xdg_open(target):
    subprocess.Popen(["xdg-open", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True, env=ENV)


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
                  "version": found[1] if found else None, "folder": download_dir()})
        elif cmd == "download":
            job = str(msg.get("job", ""))[:64]
            url = str(msg.get("url", ""))
            quality = msg.get("quality") if msg.get("quality") in QUALITIES else "best"
            folder = msg.get("folder") if FOLDER_RE.match(str(msg.get("folder", ""))) else "yt-dlp"
            if not job or not re.match(r"^https?://", url):
                send({"type": "error", "job": job, "error": "invalid request"})
                continue
            browser = msg.get("browser") if msg.get("browser") in BROWSERS else "brave"
            t = threading.Thread(target=run_job, args=(job, url, quality, folder, browser), daemon=False)
            t.start()
            threads.append(t)
        elif cmd == "cancel":
            p = jobs.get(str(msg.get("job", "")))
            if p:
                try:
                    os.killpg(p.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        elif cmd in ("open", "reveal"):
            reply = open_or_reveal(str(msg.get("path", "")), cmd == "reveal")
            send({"type": "reply", "req": msg.get("req"), **reply})
    # Browser closed the connection: let running downloads finish, then exit.
    for t in threads:
        t.join()


if __name__ == "__main__":
    main()
