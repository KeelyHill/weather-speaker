"""Download today's Area Forecast Discussion from every NWS office as test fixtures.

Usage (from the repo root, or anywhere):
  python3 tests/download_fixtures.py               all offices, into tests/fixtures/afd-<today>/
  python3 tests/download_fixtures.py MTR LOX SEW   only these offices
  python3 tests/download_fixtures.py --force       overwrite today's folder if it exists
  python3 tests/download_fixtures.py --index       only rebuild tests/fixtures/index.json

Writes the same layout as tests/fixtures/afd-2026-11-29/: one <OFFICE>.txt per
office holding the product's productText exactly as api.weather.gov returns it,
plus a manifest.json ({"date", "files"}) listing the files that downloaded.
The date is today's local date. Fixtures are gitignored (tests/fixtures/afd*).

Each run also rewrites tests/fixtures/index.json, the list of every afd-*/
folder that has a manifest. The tests read that list (a browser can't list a
folder), so they run against all the sets. Standard library only, so Apple's
/usr/bin/python3 works.
"""

import argparse
import datetime
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

API = "https://api.weather.gov"
# api.weather.gov asks every client to send a User-Agent that identifies it.
USER_AGENT = "weather-speaker test fixtures"

# The 123 offices in the first fixture set (2026-11-29), one AFD each.
OFFICES = """
ABQ ABR AFC AFG AJK AKQ ALY AMA APX ARX BGM BIS BMX BOI BOU BOX BRO BTV BUF BYZ
CAE CAR CHS CLE CRP CTP CYS DDC DLH DMX DTX DVN EAX EKA EPZ EWX FFC FGF FGZ FSD
FWD GGW GID GJT GLD GRB GRR GSP GUM GYX HFO HGX HNX HUN ICT ILM ILN ILX IND IWX
JAN JAX JKL KEY LBF LCH LIX LKN LMK LOT LOX LSX LUB LWX LZK MAF MEG MFL MFR MHX
MKX MLB MOB MPX MQT MRX MSO MTR OAX OHX OKX OTX OUN PAH PBZ PDT PHI PIH PPG PQR
PSR PUB RAH REV RIW RLX RNK SEW SGF SGX SHV SJT SJU SLC STO TAE TBW TFX TOP TSA
TWC UNR VEF
""".split()

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def fetch_afd(office, attempts=3):
    """Latest AFD productText for one office. Retries server errors and timeouts."""
    url = f"{API}/products/types/AFD/locations/{office}/latest"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/geo+json"})
    for attempt in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                text = json.load(res).get("productText") or ""
            if not text.strip():
                raise RuntimeError("empty productText")
            return text
        except urllib.error.HTTPError as err:
            if err.code < 500 or attempt == attempts:
                raise
        except (urllib.error.URLError, TimeoutError):
            if attempt == attempts:
                raise
        time.sleep(2 * attempt)


def write_index():
    """List every afd-*/ folder with a manifest in fixtures/index.json, for the tests."""
    folders = sorted(p.name for p in FIXTURES.glob("afd-*") if (p / "manifest.json").is_file())
    (FIXTURES / "index.json").write_text(json.dumps({"folders": folders}, indent=0) + "\n", encoding="utf-8")
    print(f"Indexed {len(folders)} fixture sets in {FIXTURES / 'index.json'}")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("offices", nargs="*", help="office codes (default: all %d)" % len(OFFICES))
    parser.add_argument("--force", action="store_true", help="overwrite today's folder if it already exists")
    parser.add_argument("--index", action="store_true", help="only rebuild fixtures/index.json, download nothing")
    args = parser.parse_args()
    if args.index:
        FIXTURES.mkdir(parents=True, exist_ok=True)
        return write_index()

    offices = sorted({o.upper() for o in args.offices}) or OFFICES
    date = datetime.date.today().isoformat()
    out = FIXTURES / f"afd-{date}"
    if out.exists() and not args.force:
        sys.exit(f"{out} already exists. Use --force to overwrite it.")
    out.mkdir(parents=True, exist_ok=True)

    files, failed = [], []
    for i, office in enumerate(offices, 1):
        try:
            text = fetch_afd(office)
        except Exception as err:  # report and keep going; the manifest lists only what saved
            failed.append(office)
            print(f"[{i}/{len(offices)}] {office}: FAILED ({err})", flush=True)
            continue
        (out / f"{office}.txt").write_text(text, encoding="utf-8", newline="")
        files.append(f"{office}.txt")
        print(f"[{i}/{len(offices)}] {office}: {len(text)} chars", flush=True)
        time.sleep(0.25)  # be gentle with api.weather.gov

    (out / "manifest.json").write_text(json.dumps({"date": date, "files": files}, indent=0), encoding="utf-8")
    print(f"\nSaved {len(files)} of {len(offices)} to {out}")
    write_index()
    if failed:
        print("Failed: " + " ".join(failed))
        sys.exit(1)


if __name__ == "__main__":
    main()
