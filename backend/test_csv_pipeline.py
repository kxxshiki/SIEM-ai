"""Smoke-test the same CSV parser and normalizer used by log uploads."""

from pathlib import Path

from app.services.log_parser_service import parse_file_content
from app.services.normalization_service import normalize


if __name__ == "__main__":
    csv_files = sorted(Path(__file__).parent.glob("*.csv"))
    if not csv_files:
        raise SystemExit("No local CSV files available for the optional smoke check.")
    for path in csv_files:
        rows = parse_file_content(path.read_text(encoding="utf-8-sig", errors="replace"), path.name)
        if not rows:
            raise SystemExit(f"No records parsed from {path.name}")
        normalized = [normalize(row) for row in rows[:3]]
        assert all(row.get("raw_log") for row in normalized)
        print(f"{path.name}: {len(rows)} rows parsed, {len(normalized)} sample rows normalized")
