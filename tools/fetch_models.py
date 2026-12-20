"""Archive the files the default Piper and Kokoro voices download, for a local backup.

Usage (from the repo root, or anywhere):
  python3 tools/fetch_models.py             download whatever is missing into vendor/
  python3 tools/fetch_models.py --list      print what would be downloaded, and stop
  python3 tools/fetch_models.py --verify    re-check every saved file against vendor/manifest.json
  python3 tools/fetch_models.py --force     download everything again, even files already saved

Each file is saved under vendor/ at its URL's host and path, for example
vendor/huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/norman/medium/en_US-norman-medium.onnx,
so the folder mirrors the original sites. vendor/manifest.json records each
file's URL, size, SHA-256 and, for Hugging Face, the exact commit it came from.
vendor/ is gitignored: this is a backup, not something to commit (several files
are over GitHub's 100 MB limit). The app does not read vendor/; it still loads
from the web.

The URLs below copy the constants in js/piper-worker.js and js/kokoro-worker.js
(and the runtime files kokoro-js loads by itself). If those change, update this list.
Standard library only, so Apple's /usr/bin/python3 works.
"""

import argparse
import datetime
import hashlib
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

USER_AGENT = "weather-speaker model archive"
VENDOR = Path(__file__).resolve().parent.parent / "vendor"
MANIFEST = VENDOR / "manifest.json"

JSDELIVR = "https://cdn.jsdelivr.net/npm"
HF = "https://huggingface.co"

# --- Piper (js/piper-worker.js) ---------------------------------------------
ORT = f"{JSDELIVR}/onnxruntime-web@1.22.0/dist"
ORT_FALLBACK = f"{JSDELIVR}/onnxruntime-web@1.18.0/dist"  # single-threaded, for older iPads
PIPER_CDN = [
    f"{ORT}/ort.wasm.min.mjs",
    f"{ORT}/ort-wasm-simd-threaded.mjs",
    f"{ORT}/ort-wasm-simd-threaded.wasm",
    f"{ORT_FALLBACK}/esm/ort.wasm.min.js",
    f"{ORT_FALLBACK}/ort-wasm-simd.wasm",
    f"{ORT_FALLBACK}/ort-wasm.wasm",  # 1.18 picks this one on browsers without WASM SIMD
    f"{JSDELIVR}/@diffusionstudio/vits-web@1.0.3/dist/piper-DeOu3H9E.js",
    f"{JSDELIVR}/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.wasm",
    f"{JSDELIVR}/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data",
]
PIPER_REPO = "rhasspy/piper-voices"
# Only the default voice (js/piper-worker.js also offers ljspeech/high and ryan/high).
PIPER_VOICES = [
    "en/en_US/norman/medium/en_US-norman-medium",
]
PIPER_FILES = [f"{v}{ext}" for v in PIPER_VOICES for ext in (".onnx", ".onnx.json")]
# Each voice's license and source notes. Saved if present; a missing one is not an error.
PIPER_EXTRAS = [f"{v.rsplit('/', 1)[0]}/MODEL_CARD" for v in PIPER_VOICES]

# --- Kokoro (js/kokoro-worker.js, plus what kokoro-js loads itself) -----------
KOKORO_CDN = [
    f"{JSDELIVR}/kokoro-js@1.2.1/dist/kokoro.web.js",
    # kokoro.web.js bundles transformers.js 3.5.1, which loads its onnxruntime from here.
    f"{JSDELIVR}/@huggingface/transformers@3.5.1/dist/ort-wasm-simd-threaded.jsep.mjs",
    f"{JSDELIVR}/@huggingface/transformers@3.5.1/dist/ort-wasm-simd-threaded.jsep.wasm",
]
KOKORO_REPO = "onnx-community/Kokoro-82M-v1.0-ONNX"
KOKORO_REVISION = "468588286ebb2dd77c25b9771e5d165896538cce"  # latest commit as of 2026-12-20
# Only the default voice (js/voices.js). Every Kokoro voice shares model_q4.onnx; each voice
# is just a small file, voices/<id>.bin. Add ids here to keep more, e.g. "af_heart".
KOKORO_VOICES = ["am_liam"]
KOKORO_FILES = [
    "config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "onnx/model_q4.onnx",  # the app loads dtype q4 on WASM
    *[f"voices/{v}.bin" for v in KOKORO_VOICES],
]
KOKORO_EXTRAS = ["README.md"]


def hf_head_revision(repo):
    """The commit that "main" points at right now, so the manifest can name it."""
    url = f"{HF}/api/models/{repo}/revision/main"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.load(res)["sha"]


def build_list(piper_revision):
    """Every file to save: dicts of {url (what the app loads), source (what we download), revision, optional}."""
    items = []

    def add(url, source=None, revision=None, optional=False):
        items.append({"url": url, "source": source or url, "revision": revision, "optional": optional})

    for url in PIPER_CDN + KOKORO_CDN:
        add(url)
    for repo, revision, files, extras in (
        (PIPER_REPO, piper_revision, PIPER_FILES, PIPER_EXTRAS),
        (KOKORO_REPO, KOKORO_REVISION, KOKORO_FILES, KOKORO_EXTRAS),
    ):
        for name, optional in [(f, False) for f in files] + [(f, True) for f in extras]:
            # Saved under resolve/main (the URL the app uses), downloaded from the pinned commit.
            add(f"{HF}/{repo}/resolve/main/{name}", f"{HF}/{repo}/resolve/{revision}/{name}", revision, optional)
    return items


def local_path(url):
    parts = urllib.parse.urlsplit(url)
    return VENDOR / parts.netloc / urllib.parse.unquote(parts.path).lstrip("/")


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def download(source, dest):
    """Stream to dest.part, then rename, so an interrupted run never leaves a half file. Returns (bytes, sha256)."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(source, headers={"User-Agent": USER_AGENT})
    digest = hashlib.sha256()
    size = 0
    with urllib.request.urlopen(req, timeout=60) as res, open(part, "wb") as out:
        total = int(res.headers.get("Content-Length") or 0)
        for block in iter(lambda: res.read(1 << 20), b""):
            out.write(block)
            digest.update(block)
            size += len(block)
            if total > 5_000_000:
                print(f"\r    {size / 1e6:6.1f} / {total / 1e6:.1f} MB", end="", flush=True)
        if total > 5_000_000:
            print()
    if total and size != total:
        part.unlink()
        raise RuntimeError(f"got {size} bytes, expected {total}")
    part.replace(dest)
    return size, digest.hexdigest()


def load_manifest():
    if MANIFEST.exists():
        return {entry["url"]: entry for entry in json.loads(MANIFEST.read_text())["files"]}
    return {}


def save_manifest(entries):
    VENDOR.mkdir(parents=True, exist_ok=True)
    data = {
        "updated": datetime.datetime.now().isoformat(timespec="seconds"),
        "files": sorted(entries.values(), key=lambda e: e["path"]),
    }
    MANIFEST.write_text(json.dumps(data, indent=2) + "\n")


def verify():
    entries = load_manifest()
    if not entries:
        sys.exit(f"No manifest at {MANIFEST}; run without --verify first.")
    bad = 0
    for entry in entries.values():
        path = VENDOR / entry["path"]
        if not path.exists():
            problem = "missing"
        elif path.stat().st_size != entry["bytes"]:
            problem = f"size {path.stat().st_size}, expected {entry['bytes']}"
        elif sha256_of(path) != entry["sha256"]:
            problem = "checksum differs"
        else:
            continue
        bad += 1
        print(f"BAD  {entry['path']}: {problem}")
    print(f"{len(entries) - bad} of {len(entries)} files OK.")
    sys.exit(1 if bad else 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--list", action="store_true", help="print the files and stop")
    parser.add_argument("--verify", action="store_true", help="check saved files against the manifest")
    parser.add_argument("--force", action="store_true", help="download files that are already saved")
    args = parser.parse_args()

    if args.verify:
        verify()

    try:
        piper_revision = hf_head_revision(PIPER_REPO)
    except (urllib.error.URLError, KeyError, ValueError) as err:
        print(f"Could not look up {PIPER_REPO}'s current commit ({err}); using main.")
        piper_revision = "main"

    items = build_list(piper_revision)
    if args.list:
        for item in items:
            print(("(optional) " if item["optional"] else "") + item["source"])
        print(f"{len(items)} files -> {VENDOR}")
        return

    entries = load_manifest()
    failed = []
    for n, item in enumerate(items, 1):
        dest = local_path(item["url"])
        rel = dest.relative_to(VENDOR).as_posix()
        if dest.exists() and item["url"] in entries and not args.force:
            print(f"[{n}/{len(items)}] have {rel}")
            continue
        print(f"[{n}/{len(items)}] get  {rel}")
        try:
            size, digest = download(item["source"], dest)
        except (urllib.error.URLError, OSError, RuntimeError) as err:
            if item["optional"] and isinstance(err, urllib.error.HTTPError) and err.code == 404:
                print("    not found (optional, skipped)")
                continue
            print(f"    FAILED: {err}")
            failed.append(rel)
            continue
        entries[item["url"]] = {
            "url": item["url"],
            "source": item["source"],
            "revision": item["revision"],
            "path": rel,
            "bytes": size,
            "sha256": digest,
            "downloaded": datetime.datetime.now().isoformat(timespec="seconds"),
        }
        save_manifest(entries)  # after every file, so an interrupted run keeps what it got

    total = sum(e["bytes"] for e in entries.values())
    print(f"\n{len(entries)} files, {total / 1e6:.0f} MB in {VENDOR}")
    if failed:
        print(f"{len(failed)} failed (run again to retry): " + ", ".join(failed))
        sys.exit(1)


if __name__ == "__main__":
    main()
