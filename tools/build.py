#!/usr/bin/env python3
"""Builds the upload packages into dist/.

  dist/unigrb-<version>-firefox.zip   upload to addons.mozilla.org (rename to .xpi works too)
  dist/unigrb-<version>-chromium.zip  for GitHub releases (unzip, then load unpacked)

manifest.json in the repo is the Chromium manifest. The Firefox package gets a
rewritten copy: no "key"/"minimum_chrome_version", an event-page background
("scripts" instead of "service_worker"), and browser_specific_settings with the
add-on ID and the data-collection declaration Mozilla requires.

The Firefox manifest also gets an update_url: Firefox checks updates.json in
this repo about once a day and installs newer signed versions from GitHub Releases.

Usage:
  python3 tools/build.py            build the zips
  python3 tools/build.py --release  add the current version to updates.json; run it
                                    only after the GitHub release with the signed
                                    unigrb-<version>-firefox.xpi is published, then commit
"""

import json
import os
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
GECKO_ID = "unigrb@cgiangreco"  # keep in sync with native/install.sh
REPO = "cgiangreco/unigrb"
UPDATE_URL = f"https://raw.githubusercontent.com/{REPO}/main/updates.json"

# Files that ship in the extension (everything else, like native/ and tools/, does not).
INCLUDE_EXT = {".js", ".html", ".css", ".png"}
INCLUDE_FILES = {"LICENSE"}
SKIP_DIRS = {".git", "dist", "tools", "native", "node_modules"}


def files():
    out = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for f in sorted(filenames):
            rel = os.path.relpath(os.path.join(dirpath, f), ROOT)
            if f == "manifest.json" and dirpath == ROOT:
                continue
            if os.path.splitext(f)[1] in INCLUDE_EXT or rel in INCLUDE_FILES:
                out.append(rel)
    return out


def firefox_manifest(m):
    m = json.loads(json.dumps(m))
    m.pop("key", None)
    m.pop("minimum_chrome_version", None)
    # i18n.js first: the service worker loads it with importScripts, an event page can't.
    m["background"] = {"scripts": ["i18n.js", m["background"]["service_worker"]]}
    m["browser_specific_settings"] = {
        "gecko": {
            "id": GECKO_ID,
            # 140 = first Firefox with the built-in data-collection consent.
            "strict_min_version": "140.0",
            # Nothing is sent to the developer or anyone else; everything stays local.
            "data_collection_permissions": {"required": ["none"]},
            "update_url": UPDATE_URL,
        }
    }
    return m


def write_zip(path, manifest, names):
    # Fixed timestamps so identical sources give identical zips.
    stamp = (2026, 1, 1, 0, 0, 0)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        info = zipfile.ZipInfo("manifest.json", stamp)
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, json.dumps(manifest, indent=2) + "\n")
        for rel in names:
            info = zipfile.ZipInfo(rel.replace(os.sep, "/"), stamp)
            info.compress_type = zipfile.ZIP_DEFLATED
            with open(os.path.join(ROOT, rel), "rb") as fh:
                z.writestr(info, fh.read())


def add_release(ver):
    """Lists ver in updates.json, pointing at the signed xpi on its GitHub release."""
    path = os.path.join(ROOT, "updates.json")
    try:
        with open(path) as fh:
            data = json.load(fh)
    except FileNotFoundError:
        data = {"addons": {GECKO_ID: {"updates": []}}}
    updates = data["addons"][GECKO_ID]["updates"]
    if not any(u["version"] == ver for u in updates):
        updates.append({
            "version": ver,
            # Release tags are the bare version (1.6.8), the signed file unigrb-<ver>-firefox.xpi.
            "update_link": f"https://github.com/{REPO}/releases/download/{ver}/unigrb-{ver}-firefox.xpi",
        })
    with open(path, "w") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    print(f"updates.json now offers {ver}; commit and push it")


def main():
    with open(os.path.join(ROOT, "manifest.json")) as fh:
        m = json.load(fh)
    if "--release" in sys.argv[1:]:
        add_release(m["version"])
        return
    os.makedirs(DIST, exist_ok=True)
    names = files()
    ver = m["version"]
    ff = os.path.join(DIST, f"unigrb-{ver}-firefox.zip")
    cr = os.path.join(DIST, f"unigrb-{ver}-chromium.zip")
    write_zip(ff, firefox_manifest(m), names)
    # Keeps "key": loaded unpacked from a release, the extension gets the same ID as from
    # the repo, which the yt-dlp helper checks. (Not for the Chrome Web Store, which rejects it.)
    write_zip(cr, m, names)
    print(f"{len(names) + 1} files")
    print(os.path.relpath(ff, ROOT))
    print(os.path.relpath(cr, ROOT))


if __name__ == "__main__":
    main()
