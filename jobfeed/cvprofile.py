"""Refresh the CV keyword lists in bot/profile.local.json (gitignored) for the bot's apply package.

    python -m jobfeed.cvprofile            # then: cd bot && npx wrangler@4 secret put PROFILE < profile.local.json

For every CV in profile.local.json → cvs[] ({label, file}), records which bot/src/keywords.json terms the
CV literally contains (same rule as cvmatch). Other keys (rates, note template) are kept as they are.
Run again after changing a CV.
"""
import json
import re
import sys
import zipfile
from pathlib import Path

from jobfeed.cvmatch import cv_text, present

ROOT = Path(__file__).resolve().parent.parent
PROFILE = ROOT / "bot" / "profile.local.json"
KEYWORDS = ROOT / "bot" / "src" / "keywords.json"


def text_of(path: Path) -> str:
    if path.suffix.lower() == ".docx":
        xml = zipfile.ZipFile(path).read("word/document.xml").decode("utf-8")
        return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", xml))
    return cv_text(path)


def main() -> int:
    profile = json.loads(PROFILE.read_text(encoding="utf-8"))
    keywords = json.loads(KEYWORDS.read_text(encoding="utf-8"))
    cv_dir = Path(profile["cv_dir"])
    sys.stdout.reconfigure(encoding="utf-8")
    for cv in profile["cvs"]:
        text = text_of(cv_dir / cv["file"])
        cv["keywords"] = [k.split("|")[0].strip() for k in keywords if present(text, k)]
        print(f"{cv['label']}: {len(cv['keywords'])} — {', '.join(cv['keywords'])}")
    PROFILE.write_text(json.dumps(profile, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{PROFILE.stat().st_size} bytes → {PROFILE}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
