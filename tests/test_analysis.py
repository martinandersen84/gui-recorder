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
    monkeypatch.setattr(analysis, "_sizes_from_btree_pages", lambda path, con, progress: None)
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


def test_page_count_matches_dbstat(tmp_path):
    """Counting b-tree pages gives the same sizes as dbstat, also for deep trees."""
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE state_attributes (attributes_id INTEGER PRIMARY KEY, shared_attrs TEXT)")
    con.executemany(
        "INSERT INTO states (metadata_id, state, last_updated_ts) VALUES (?, ?, ?)",
        [(1, "x" * 20, NOW - i) for i in range(150_000)],
    )
    con.executemany("INSERT INTO state_attributes (shared_attrs) VALUES (?)", [("{}" * 50,) for _ in range(20_000)])
    con.commit()
    con.close()

    ro = analysis._open_read_only(str(db))
    try:
        prog = analysis._Progress(None)
        counted = analysis._sizes_from_btree_pages(str(db), ro, prog)
        measured = analysis._sizes_from_dbstat(ro, 0, prog)
    finally:
        ro.close()
    if measured is None:  # SQLite without dbstat
        return
    assert counted == measured
    assert counted["states"] > 1_000_000  # several levels deep

    fast = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu"}, 90.0, now=NOW)
    exact = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu"}, 90.0, now=NOW, exact=True)
    assert fast["sizes_method"] == "pages" and exact["sizes_method"] == "dbstat"
    assert fast["raw_bytes"] == exact["raw_bytes"]


def test_page_count_rejects_other_files(tmp_path):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    ro = analysis._open_read_only(str(db))
    try:
        broken = tmp_path / "broken.db"
        broken.write_bytes(b"not a database" * 100)
        assert analysis._sizes_from_btree_pages(str(broken), ro, analysis._Progress(None)) is None
    finally:
        ro.close()


def test_unused_last_seen(tmp_path):
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    result = analysis.analyze(str(db), db.stat().st_size, {"sensor.cpu", "sensor.outdoor"}, 90.0, now=NOW)
    (deleted,) = result["unused"]
    # Raw values are newer (15 days) than the long-term values (100 days).
    assert deleted["last_seen"] == NOW - 15 * DAY
    assert result["format"] == analysis.FORMAT_VERSION


def test_page_count_reads_wal(tmp_path):
    """Changes that are still only in the -wal file are counted too."""
    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    writer = sqlite3.connect(db)
    writer.execute("PRAGMA journal_mode=WAL")
    writer.execute("PRAGMA wal_autocheckpoint=0")
    writer.executemany(
        "INSERT INTO states (metadata_id, state, last_updated_ts) VALUES (?, ?, ?)",
        [(2, "y" * 30, NOW - i) for i in range(120_000)],
    )
    writer.commit()
    try:
        assert (tmp_path / "home-assistant_v2.db-wal").stat().st_size > 1_000_000
        ro = analysis._open_read_only(str(db))
        try:
            prog = analysis._Progress(None)
            counted = analysis._sizes_from_btree_pages(str(db), ro, prog)
            measured = analysis._sizes_from_dbstat(ro, 0, prog)
        finally:
            ro.close()
        assert counted is not None
        if measured is not None:
            assert counted == measured
    finally:
        writer.close()


def test_page_count_while_home_assistant_writes(tmp_path, monkeypatch):
    """Home Assistant writes and checkpoints during the scan: counting pages must still work."""
    import threading

    db = tmp_path / "home-assistant_v2.db"
    _make_db(db)
    setup = sqlite3.connect(db)
    setup.execute("PRAGMA journal_mode=WAL")
    setup.executemany(
        "INSERT INTO states (metadata_id, state, last_updated_ts) VALUES (?, ?, ?)",
        [(2, "y" * 30, NOW - i) for i in range(60_000)],
    )
    setup.commit()
    setup.close()

    stop = threading.Event()

    def write() -> None:
        con = sqlite3.connect(db, timeout=0.2)
        con.execute("PRAGMA wal_autocheckpoint=20")  # checkpoints (and -wal restarts) all the time
        i = 0
        while not stop.is_set():
            i += 1
            try:
                con.executemany(
                    "INSERT INTO states (metadata_id, state, last_updated_ts) VALUES (?, ?, ?)",
                    [(3, "z" * 40, NOW + i) for _ in range(300)],
                )
                con.execute("DELETE FROM states WHERE metadata_id = 3 AND last_updated_ts < ?", (NOW + i - 3,))
                con.commit()
            except sqlite3.OperationalError:
                con.rollback()
        con.close()

    # Slow the scan down between locating the -wal frames and reading them.
    real_wal_pages = analysis._wal_pages

    def slow_wal_pages(*args):
        result = real_wal_pages(*args)
        stop.wait(0.05)
        return result

    monkeypatch.setattr(analysis, "_wal_pages", slow_wal_pages)
    writer = threading.Thread(target=write)
    writer.start()
    try:
        time.sleep(0.3)
        ro = analysis._open_read_only(str(db))
        try:
            for _ in range(15):
                assert analysis._sizes_from_btree_pages_safely(str(db), ro, analysis._Progress(None)) is not None
        finally:
            ro.close()
    finally:
        stop.set()
        writer.join()
