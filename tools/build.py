#!/usr/bin/env python3
"""Builds the upload packages into dist/.

  dist/unigrb-<version>-firefox.zip   upload to addons.mozilla.org (rename to .xpi works too)
  dist/unigrb-<version>-chromium.zip  for GitHub releases (unzip, then load unpacked)

manifest.json in the repo is the Chromium manifest. The Firefox package gets a
rewritten copy: no "key"/"minimum_chrome_version", an event-page background
("scripts" instead of "service_worker"), and browser_specific_settings with the
add-on ID and the data-collection declaration Mozilla requires.

Usage: python3 tools/build.py
"""

import json
import os
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
GECKO_ID = "unigrb@cgiangreco"  # keep in sync with native/install.sh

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
    m["background"] = {"scripts": [m["background"]["service_worker"]]}
    m["browser_specific_settings"] = {
        "gecko": {
            "id": GECKO_ID,
            # 140 = first Firefox with the built-in data-collection consent.
            "strict_min_version": "140.0",
            # Nothing is sent to the developer or anyone else; everything stays local.
            "data_collection_permissions": {"required": ["none"]},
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


def main():
    with open(os.path.join(ROOT, "manifest.json")) as fh:
        m = json.load(fh)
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
