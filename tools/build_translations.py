"""Turn translations/keepwise.csv into the panel's translations.js.

Run from the repository root:  python3 tools/build_translations.py
"""

import csv
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "translations" / "keepwise.csv"
TARGET = ROOT / "custom_components" / "keepwise" / "frontend" / "translations.js"


def main() -> None:
    languages: dict[str, dict[str, str]] = {}
    with SOURCE.open(encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        langs = [c for c in reader.fieldnames if c not in ("key", "context")]
        for lang in langs:
            languages[lang] = {}
        for row in reader:
            for lang in langs:
                languages[lang][row["key"]] = row[lang]
    TARGET.write_text(
        "// Generated from translations/keepwise.csv by tools/build_translations.py. Do not edit.\n"
        f"export const TRANSLATIONS = {json.dumps(languages, ensure_ascii=False, indent=1)};\n",
        encoding="utf-8",
    )
    print(f"{TARGET.relative_to(ROOT)}: {', '.join(f'{k} ({len(v)})' for k, v in languages.items())}")


if __name__ == "__main__":
    main()
