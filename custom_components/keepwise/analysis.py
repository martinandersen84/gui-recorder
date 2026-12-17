"""Read-only analysis of the Home Assistant recorder database (SQLite).

This module has no Home Assistant imports, so it can be tested on its own.
It opens its own read-only connection and never writes to the database.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
import sqlite3
import time

# Tables whose rows follow purge_keep_days ("raw values").
RAW_TABLES = {
    "states",
    "state_attributes",
    "states_meta",
    "events",
    "event_data",
    "event_types",
    "statistics_short_term",
    "recorder_runs",
    "schema_changes",
    "migration_changes",
}
# Tables with long-term statistics (hourly mean/min/max, kept forever by default).
LONG_TERM_TABLES = {"statistics", "statistics_meta", "statistics_runs"}

# Rough bytes per row, only used when SQLite cannot report exact sizes (no dbstat).
_FALLBACK_ROW_BYTES = {
    "states": 120,
    "state_attributes": 350,
    "events": 60,
    "event_data": 200,
    "statistics_short_term": 90,
    "statistics": 90,
}

SECONDS_PER_DAY = 86400

# Steps of an analysis, in order, as reported to the progress callback.
STEPS = ("sizes", "entities", "statistics", "forecast")
SUGGESTED_RAW_DAYS = 30


@dataclass
class _Sizes:
    by_table: dict[str, int]
    exact: bool


def _open_read_only(db_path: str) -> sqlite3.Connection:
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30, check_same_thread=False)
    con.execute("PRAGMA query_only = 1")
    return con


def _table_of_each_object(con: sqlite3.Connection) -> dict[str, str]:
    """Map every table and index name to the table it belongs to."""
    return {
        name: tbl
        for name, tbl in con.execute(
            "SELECT name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index')"
        )
    }


def _has_table(con: sqlite3.Connection, name: str) -> bool:
    return (
        con.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone()
        is not None
    )


def _sizes_from_dbstat(con: sqlite3.Connection, owner: dict[str, str]) -> dict[str, int] | None:
    try:
        rows = con.execute("SELECT name, SUM(pgsize) FROM dbstat GROUP BY name").fetchall()
    except sqlite3.Error:
        return None
    by_table: dict[str, int] = {}
    for name, size in rows:
        table = owner.get(name, name)
        by_table[table] = by_table.get(table, 0) + int(size or 0)
    return by_table


def _sizes_estimated(con: sqlite3.Connection, used_bytes: int) -> dict[str, int]:
    """Spread the used file size over the tables by row count and typical row size."""
    weights: dict[str, float] = {}
    for table, row_bytes in _FALLBACK_ROW_BYTES.items():
        if _has_table(con, table):
            count = con.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]  # noqa: S608 - fixed names
            weights[table] = count * row_bytes
    total = sum(weights.values()) or 1
    return {table: int(used_bytes * w / total) for table, w in weights.items()}


def _table_sizes(con: sqlite3.Connection, used_bytes: int) -> _Sizes:
    owner = _table_of_each_object(con)
    exact = _sizes_from_dbstat(con, owner)
    if exact is not None:
        return _Sizes(exact, True)
    return _Sizes(_sizes_estimated(con, used_bytes), False)


def _rows_per_entity(con: sqlite3.Connection) -> dict[str, int]:
    if _has_table(con, "states_meta"):
        query = """
            SELECT sm.entity_id, c.cnt
            FROM (SELECT metadata_id, COUNT(*) AS cnt FROM states GROUP BY metadata_id) c
            JOIN states_meta sm ON sm.metadata_id = c.metadata_id
        """
    else:
        query = "SELECT entity_id, COUNT(*) FROM states GROUP BY entity_id"
    result: dict[str, int] = {}
    for entity_id, count in con.execute(query):
        if entity_id:
            result[entity_id] = result.get(entity_id, 0) + int(count)
    return result


def _statistics_rows_per_id(con: sqlite3.Connection) -> dict[str, int]:
    if not (_has_table(con, "statistics") and _has_table(con, "statistics_meta")):
        return {}
    query = """
        SELECT m.statistic_id, c.cnt
        FROM (SELECT metadata_id, COUNT(*) AS cnt FROM statistics GROUP BY metadata_id) c
        JOIN statistics_meta m ON m.id = c.metadata_id
    """
    return {sid: int(cnt) for sid, cnt in con.execute(query) if sid}


def _scalar(con: sqlite3.Connection, query: str, params: Iterable = ()) -> float | None:
    row = con.execute(query, tuple(params)).fetchone()
    return None if row is None or row[0] is None else row[0]


def _sum(sizes: dict[str, int], tables: set[str]) -> int:
    return sum(size for table, size in sizes.items() if table in tables)


def analyze(
    db_path: str,
    file_bytes: int,
    existing_entity_ids: set[str],
    keep_days: float,
    now: float | None = None,
    progress: Callable[[str], None] | None = None,
) -> dict:
    """Analyse the database and return plain numbers for the panel.

    file_bytes is the size of the .db file plus its -wal and -shm files.
    existing_entity_ids are all entity ids Home Assistant still knows.
    progress, if given, is called with the name of each step as it starts
    (see STEPS); it runs in the calling thread.
    """
    step = progress or (lambda _name: None)
    now = time.time() if now is None else now
    started = time.monotonic()
    con = _open_read_only(db_path)
    try:
        page_size = int(_scalar(con, "PRAGMA page_size") or 4096)
        page_count = int(_scalar(con, "PRAGMA page_count") or 0)
        free_pages = int(_scalar(con, "PRAGMA freelist_count") or 0)
        free_in_file = free_pages * page_size
        used_bytes = max(0, page_count - free_pages) * page_size

        step("sizes")
        sizes = _table_sizes(con, used_bytes)
        step("entities")
        state_rows = _rows_per_entity(con)
        step("statistics")
        stat_rows = _statistics_rows_per_id(con)

        oldest_state = _scalar(con, "SELECT MIN(last_updated_ts) FROM states") if _has_table(con, "states") else None
        stat_rows_30d = 0
        if _has_table(con, "statistics"):
            stat_rows_30d = int(
                _scalar(con, "SELECT COUNT(*) FROM statistics WHERE start_ts >= ?", (now - 30 * SECONDS_PER_DAY,))
                or 0
            )
    finally:
        con.close()

    step("forecast")
    by_table = sizes.by_table
    raw_bytes = _sum(by_table, RAW_TABLES)
    long_term_bytes = _sum(by_table, LONG_TERM_TABLES)
    other_bytes = max(0, sum(by_table.values()) - raw_bytes - long_term_bytes)
    raw_bytes += other_bytes  # unknown tables follow the raw data

    total_state_rows = sum(state_rows.values())
    total_stat_rows = sum(stat_rows.values())
    bytes_per_state = (by_table.get("states", 0) / total_state_rows) if total_state_rows else 0
    bytes_per_stat = (by_table.get("statistics", 0) / total_stat_rows) if total_stat_rows else 0

    # Unused data: history of entities Home Assistant no longer knows.
    unused: dict[str, dict] = {}
    for entity_id, rows in state_rows.items():
        if entity_id not in existing_entity_ids:
            unused.setdefault(entity_id, {"entity_id": entity_id, "state_rows": 0, "stat_rows": 0})["state_rows"] = rows
    for statistic_id, rows in stat_rows.items():
        # External statistics (domain:object) are not entities; leave them alone.
        if ":" in statistic_id or statistic_id in existing_entity_ids:
            continue
        unused.setdefault(statistic_id, {"entity_id": statistic_id, "state_rows": 0, "stat_rows": 0})["stat_rows"] = rows
    unused_list = []
    for item in unused.values():
        item["bytes"] = int(item["state_rows"] * bytes_per_state + item["stat_rows"] * bytes_per_stat)
        unused_list.append(item)
    unused_list.sort(key=lambda x: x["bytes"], reverse=True)
    unused_raw_bytes = int(sum(x["state_rows"] for x in unused_list) * bytes_per_state)
    unused_lt_bytes = int(sum(x["stat_rows"] for x in unused_list) * bytes_per_stat)
    unused_bytes = unused_raw_bytes + unused_lt_bytes

    # Largest entities (raw + long-term rows).
    largest = []
    for entity_id in set(state_rows) | {s for s in stat_rows if ":" not in s}:
        if entity_id not in existing_entity_ids:
            continue
        b = int(state_rows.get(entity_id, 0) * bytes_per_state + stat_rows.get(entity_id, 0) * bytes_per_stat)
        largest.append({"entity_id": entity_id, "state_rows": state_rows.get(entity_id, 0),
                        "stat_rows": stat_rows.get(entity_id, 0), "bytes": b})
    largest.sort(key=lambda x: x["bytes"], reverse=True)

    # Forecast. Raw values stay roughly constant once keep_days is reached; old unused
    # raw values disappear with the normal purge. Long-term values keep growing.
    covered_days = keep_days
    if oldest_state is not None:
        covered_days = min(keep_days, max(1.0, (now - float(oldest_state)) / SECONDS_PER_DAY))
    active_raw = max(0, raw_bytes - unused_raw_bytes)
    raw_per_day = active_raw / covered_days if covered_days else 0
    long_term_per_day = stat_rows_30d * bytes_per_stat / 30
    raw_steady = raw_per_day * keep_days
    in_one_year = raw_steady + long_term_bytes + long_term_per_day * 365
    per_month = (in_one_year - (raw_bytes + long_term_bytes)) / 12

    suggested_days = min(keep_days, SUGGESTED_RAW_DAYS)
    possible = raw_per_day * suggested_days + max(0, long_term_bytes - unused_lt_bytes)

    return {
        "generated_at": now,
        "duration_s": round(time.monotonic() - started, 1),
        "sizes_exact": sizes.exact,
        "file_bytes": file_bytes,
        "used_bytes": used_bytes,
        "free_in_file_bytes": free_in_file,
        "raw_bytes": raw_bytes,
        "long_term_bytes": long_term_bytes,
        "unused_bytes": unused_bytes,
        "unused_raw_bytes": unused_raw_bytes,
        "unused_long_term_bytes": unused_lt_bytes,
        "state_rows": total_state_rows,
        "stat_rows": total_stat_rows,
        "unused_state_rows": sum(x["state_rows"] for x in unused_list),
        "entities_with_history": len(state_rows),
        "oldest_state_ts": oldest_state,
        "keep_days": keep_days,
        "forecast": {
            "in_one_year_bytes": int(in_one_year),
            "per_month_bytes": int(per_month),
            "raw_per_day_bytes": int(raw_per_day),
            "long_term_per_day_bytes": int(long_term_per_day),
        },
        "possible": {
            "raw_days": suggested_days,
            "bytes": int(possible),
        },
        "unused": unused_list,
        "largest": largest[:15],
    }
