"""Tests for the read-only database analysis (no Home Assistant needed)."""

import importlib.util
import sys
from pathlib import Path
import sqlite3
import time

_SPEC = importlib.util.spec_from_file_location(
    "keepwise_analysis", Path(__file__).parent.parent / "custom_components" / "keepwise" / "analysis.py"
)
analysis = importlib.util.module_from_spec(_SPEC)
sys.modules["keepwise_analysis"] = analysis
_SPEC.loader.exec_module(analysis)

NOW = 1_800_000_000.0
DAY = 86400


def _make_db(path: Path) -> None:
    con = sqlite3.connect(path)
    con.executescript(
        """
        CREATE TABLE states_meta (metadata_id INTEGER PRIMARY KEY, entity_id TEXT);
        CREATE TABLE states (state_id INTEGER PRIMARY KEY, metadata_id INTEGER, state TEXT, last_updated_ts REAL);
        CREATE INDEX ix_states_metadata_id_last_updated_ts ON states (metadata_id, last_updated_ts);
        CREATE INDEX ix_states_last_updated_ts ON states (last_updated_ts);
        CREATE TABLE statistics_meta (id INTEGER PRIMARY KEY, statistic_id TEXT);
        CREATE TABLE statistics (id INTEGER PRIMARY KEY, metadata_id INTEGER, start_ts REAL, mean REAL, min REAL, max REAL);
        CREATE INDEX ix_statistics_start_ts ON statistics (start_ts);
        """
    )
    con.executemany(
        "INSERT INTO states_meta VALUES (?, ?)",
        [(1, "sensor.cpu"), (2, "sensor.outdoor"), (3, "sensor.deleted")],
    )
    rows = []
    for i in range(3000):
        rows.append((1, "42", NOW - (i % 20) * DAY))
    for i in range(500):
        rows.append((2, "7", NOW - (i % 20) * DAY))
    for i in range(1000):
        rows.append((3, "1", NOW - 15 * DAY))
    con.executemany("INSERT INTO states (metadata_id, state, last_updated_ts) VALUES (?, ?, ?)", rows)
    con.executemany(
        "INSERT INTO statistics_meta VALUES (?, ?)",
        [(1, "sensor.outdoor"), (2, "sensor.deleted"), (3, "sensor:external")],
    )
    stats = [(1, NOW - h * 3600, 1, 0, 2) for h in range(24 * 60)]
    stats += [(2, NOW - 100 * DAY - h * 3600, 1, 0, 2) for h in range(500)]
    stats += [(3, NOW - h * 3600, 1, 0, 2) for h in range(100)]
    con.executemany("INSERT INTO statistics (metadata_id, start_ts, mean, min, max) VALUES (?, ?, ?, ?, ?)", stats)
    con.commit()
    con.close()


def test_analyze(tmp_path):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    result = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu", "sensor.outdoor"}, 90.0, now=NOW)

    assert result["state_rows"] == 4500
    assert result["entities_with_history"] == 3
    # The deleted sensor is unused data, with states and statistics; external statistics are not.
    unused = {u["entity_id"]: u for u in result["unused"]}
    assert set(unused) == {"sensor.deleted"}
    assert unused["sensor.deleted"]["state_rows"] == 1000
    assert unused["sensor.deleted"]["stat_rows"] == 500
    assert result["unused_bytes"] == result["unused_raw_bytes"] + result["unused_long_term_bytes"] > 0
    assert result["raw_bytes"] > 0 and result["long_term_bytes"] > 0
    # Largest list holds only existing entities, biggest first.
    assert [e["entity_id"] for e in result["largest"]][0] == "sensor.cpu"
    # Database only covers 20 days, so with 90 days kept it still grows.
    assert result["forecast"]["in_one_year_bytes"] > result["raw_bytes"]
    assert result["possible"]["raw_days"] == 30
    assert result["oldest_state_ts"] == NOW - 19 * DAY


def test_estimated_sizes_without_dbstat(tmp_path, monkeypatch):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    monkeypatch.setattr(analysis, "_sizes_from_dbstat", lambda con, pages, progress: None)
    result = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu", "sensor.outdoor"}, 10.0, now=NOW)
    assert result["sizes_exact"] is False
    assert result["raw_bytes"] > 0
    assert result["possible"]["raw_days"] == 10


def test_never_writes(tmp_path):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    before = db.stat().st_mtime_ns
    time.sleep(0.01)
    analysis.analyze(str(db), db.stat().st_size, set(), 90.0, now=NOW)
    assert db.stat().st_mtime_ns == before


def test_progress_steps(tmp_path):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    seen = []
    analysis.analyze(str(db), db.stat().st_size, set(), 90.0, now=NOW, progress=lambda s, f: seen.append((s, f)))
    steps = []
    for step, _ in seen:
        if not steps or steps[-1] != step:
            steps.append(step)
    assert tuple(steps) == analysis.STEPS
    fractions = [f for _, f in seen]
    assert fractions == sorted(fractions)  # never goes backwards
    assert fractions[-1] == 1.0


def test_forecast_without_auto_purge(tmp_path):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    on = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu", "sensor.outdoor"}, 10.0, now=NOW)
    off = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu", "sensor.outdoor"}, 10.0, now=NOW, auto_purge=False)
    assert off["forecast"]["in_one_year_bytes"] > on["forecast"]["in_one_year_bytes"]
    assert off["forecast"]["per_month_bytes"] > 0


def test_per_entity_entries(tmp_path):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    result = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu", "sensor.outdoor"}, 90.0, now=NOW)
    assert result["entities"] == {"sensor.cpu": [3000, 0], "sensor.outdoor": [500, 1440]}
    assert result["possible"]["long_term_days"] == 3 * 365
