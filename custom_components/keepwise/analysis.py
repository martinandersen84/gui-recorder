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
SUGGESTED_RAW_DAYS = 30
SUGGESTED_LONG_TERM_DAYS = 3 * 365

# Steps of an analysis, in order, with their share of the progress bar.
# Measuring the tables reads the whole file, so it gets the biggest share.
STEPS = ("sizes", "entities", "statistics", "forecast")
_STEP_SHARE = {"sizes": 0.6, "entities": 0.3, "statistics": 0.09, "forecast": 0.01}

ProgressCallback = Callable[[str, float], None]


@dataclass
class _Sizes:
    by_table: dict[str, int]
    exact: bool


class _Progress:
    """Turn step-local fractions into one overall fraction, at most every 0.5 s."""

    def __init__(self, callback: ProgressCallback | None) -> None:
        self._callback = callback
        self._step = ""
        self._last = 0.0

    def start(self, step: str) -> None:
        self._step = step
        self.update(0.0, force=True)

    def update(self, fraction: float, force: bool = False) -> None:
        if self._callback is None:
            return
        now = time.monotonic()
        if not force and now - self._last < 0.5:
            return
        self._last = now
        done = 0.0
        for name in STEPS:
            if name == self._step:
                break
            done += _STEP_SHARE[name]
        overall = done + _STEP_SHARE[self._step] * max(0.0, min(1.0, fraction))
        self._callback(self._step, round(overall, 4))


def _open_read_only(db_path: str) -> sqlite3.Connection:
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30, check_same_thread=False)
    con.execute("PRAGMA query_only = 1")
    return con


def _btrees(con: sqlite3.Connection) -> list[tuple[str, str]]:
    """All tables and indexes with a b-tree, as (name, table it belongs to)."""
    return [
        (name, tbl)
        for name, tbl, rootpage in con.execute(
            "SELECT name, tbl_name, rootpage FROM sqlite_master WHERE type IN ('table', 'index')"
        )
        if rootpage
    ] + [("sqlite_schema", "sqlite_schema")]


def _has_table(con: sqlite3.Connection, name: str) -> bool:
    return (
        con.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone()
        is not None
    )


def _sizes_from_dbstat(con: sqlite3.Connection, used_pages: int, progress: _Progress) -> dict[str, int] | None:
    """Measure every b-tree page by page, so progress can be reported as we go."""
    try:
        con.execute("SELECT 1 FROM dbstat LIMIT 1").fetchall()
    except sqlite3.Error:
        return None
    by_table: dict[str, int] = {}
    pages_seen = 0
    for name, table in _btrees(con):
        cursor = con.execute("SELECT pgsize FROM dbstat WHERE name = ?", (name,))
        while rows := cursor.fetchmany(20000):
            by_table[table] = by_table.get(table, 0) + sum(r[0] or 0 for r in rows)
            pages_seen += len(rows)
            progress.update(pages_seen / used_pages if used_pages else 1.0)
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


def _table_sizes(con: sqlite3.Connection, used_bytes: int, page_size: int, progress: _Progress) -> _Sizes:
    exact = _sizes_from_dbstat(con, used_bytes // page_size if page_size else 0, progress)
    if exact is not None:
        return _Sizes(exact, True)
    return _Sizes(_sizes_estimated(con, used_bytes), False)


def _count_per_id(
    con: sqlite3.Connection, ids: list[tuple[int, str]], count_query: str, progress: _Progress
) -> dict[str, int]:
    """Count rows per metadata id one id at a time (uses the index, reports progress)."""
    result: dict[str, int] = {}
    total = len(ids) or 1
    for i, (metadata_id, name) in enumerate(ids, 1):
        count = con.execute(count_query, (metadata_id,)).fetchone()[0]
        if count and name:
            result[name] = result.get(name, 0) + int(count)
        progress.update(i / total)
    return result


def _rows_per_entity(con: sqlite3.Connection, progress: _Progress) -> dict[str, int]:
    if not _has_table(con, "states"):
        return {}
    if _has_table(con, "states_meta"):
        ids = list(con.execute("SELECT metadata_id, entity_id FROM states_meta"))
        return _count_per_id(con, ids, "SELECT COUNT(*) FROM states WHERE metadata_id = ?", progress)
    # Very old schema without states_meta.
    return {e: int(c) for e, c in con.execute("SELECT entity_id, COUNT(*) FROM states GROUP BY entity_id") if e}


def _statistics_rows_per_id(con: sqlite3.Connection, progress: _Progress) -> dict[str, int]:
    if not (_has_table(con, "statistics") and _has_table(con, "statistics_meta")):
        return {}
    ids = list(con.execute("SELECT id, statistic_id FROM statistics_meta"))
    return _count_per_id(con, ids, "SELECT COUNT(*) FROM statistics WHERE metadata_id = ?", progress)


def _scalar(con: sqlite3.Connection, query: str, params: Iterable = ()) -> float | None:
    row = con.execute(query, tuple(params)).fetchone()
    return None if row is None or row[0] is None else row[0]


def _sum(sizes: dict[str, int], tables: set[str]) -> int:
    return sum(size for table, size in sizes.items() if table in tables)


def count_states(db_path: str, entity_ids: Iterable[str]) -> int:
    """Number of raw value rows left for these entities (used while deleting)."""
    ids = list(entity_ids)
    con = _open_read_only(db_path)
    try:
        total = 0
        for start in range(0, len(ids), 500):
            chunk = ids[start : start + 500]
            marks = ",".join("?" * len(chunk))
            total += int(
                _scalar(
                    con,
                    "SELECT COUNT(*) FROM states WHERE metadata_id IN "
                    f"(SELECT metadata_id FROM states_meta WHERE entity_id IN ({marks}))",
                    chunk,
                )
                or 0
            )
        return total
    finally:
        con.close()


def analyze(
    db_path: str,
    file_bytes: int,
    existing_entity_ids: set[str],
    keep_days: float,
    now: float | None = None,
    progress: ProgressCallback | None = None,
    auto_purge: bool = True,
) -> dict:
    """Analyse the database and return plain numbers for the panel.

    file_bytes is the size of the .db file plus its -wal and -shm files.
    existing_entity_ids are all entity ids Home Assistant still knows.
    progress, if given, is called with (step, overall fraction 0..1) while the
    analysis runs (see STEPS); it runs in the calling thread.
    auto_purge False means Home Assistant never deletes old raw values.
    """
    now = time.time() if now is None else now
    started = time.monotonic()
    prog = _Progress(progress)
    con = _open_read_only(db_path)
    try:
        page_size = int(_scalar(con, "PRAGMA page_size") or 4096)
        page_count = int(_scalar(con, "PRAGMA page_count") or 0)
        free_pages = int(_scalar(con, "PRAGMA freelist_count") or 0)
        free_in_file = free_pages * page_size
        used_bytes = max(0, page_count - free_pages) * page_size

        prog.start("sizes")
        sizes = _table_sizes(con, used_bytes, page_size, prog)
        prog.start("entities")
        state_rows = _rows_per_entity(con, prog)
        prog.start("statistics")
        stat_rows = _statistics_rows_per_id(con, prog)

        prog.start("forecast")
        oldest_state = _scalar(con, "SELECT MIN(last_updated_ts) FROM states") if _has_table(con, "states") else None
        oldest_stat = None
        stat_rows_30d = 0
        stat_rows_older_suggested = 0
        if _has_table(con, "statistics"):
            oldest_stat = _scalar(con, "SELECT MIN(start_ts) FROM statistics")
            stat_rows_30d = int(
                _scalar(con, "SELECT COUNT(*) FROM statistics WHERE start_ts >= ?", (now - 30 * SECONDS_PER_DAY,))
                or 0
            )
            stat_rows_older_suggested = int(
                _scalar(
                    con,
                    "SELECT COUNT(*) FROM statistics WHERE start_ts < ?",
                    (now - SUGGESTED_LONG_TERM_DAYS * SECONDS_PER_DAY,),
                )
                or 0
            )
    finally:
        con.close()

    by_table = sizes.by_table
    raw_bytes = _sum(by_table, RAW_TABLES)
    long_term_bytes = _sum(by_table, LONG_TERM_TABLES)
    other_bytes = max(0, sum(by_table.values()) - raw_bytes - long_term_bytes)
    raw_bytes += other_bytes  # unknown tables follow the raw data

    total_state_rows = sum(state_rows.values())
    total_stat_rows = sum(stat_rows.values())
    # Bytes per entry, including the share of attributes, events and indexes, so that
    # entries x bytes per entry adds up to the raw / long-term totals.
    bytes_per_state = (raw_bytes / total_state_rows) if total_state_rows else 0
    bytes_per_stat = (long_term_bytes / total_stat_rows) if total_stat_rows else 0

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
    unused_state_rows = sum(x["state_rows"] for x in unused_list)
    unused_raw_bytes = int(unused_state_rows * bytes_per_state)
    unused_lt_bytes = int(sum(x["stat_rows"] for x in unused_list) * bytes_per_stat)
    unused_bytes = unused_raw_bytes + unused_lt_bytes

    # Entries per existing entity: [raw entries, long-term entries].
    entities: dict[str, list[int]] = {}
    for entity_id in set(state_rows) | {s for s in stat_rows if ":" not in s}:
        if entity_id in existing_entity_ids:
            entities[entity_id] = [state_rows.get(entity_id, 0), stat_rows.get(entity_id, 0)]
    largest = sorted(
        (
            {"entity_id": e, "state_rows": r, "stat_rows": s, "bytes": int(r * bytes_per_state + s * bytes_per_stat)}
            for e, (r, s) in entities.items()
        ),
        key=lambda x: x["bytes"],
        reverse=True,
    )

    # Forecast. With auto purge, raw values stay roughly constant once keep_days is
    # reached, and old unused raw values disappear. Without it, raw values keep growing.
    # Long-term values keep growing as in the last 30 days.
    raw_days_covered = keep_days
    if oldest_state is not None:
        age_days = max(1.0, (now - float(oldest_state)) / SECONDS_PER_DAY)
        raw_days_covered = min(keep_days, age_days) if auto_purge else age_days
    active_raw = max(0, raw_bytes - unused_raw_bytes)
    raw_per_day = active_raw / raw_days_covered if raw_days_covered else 0
    long_term_per_day = stat_rows_30d * bytes_per_stat / 30
    if auto_purge:
        raw_in_one_year = raw_per_day * keep_days
    else:
        raw_in_one_year = raw_bytes + raw_per_day * 365
    in_one_year = raw_in_one_year + long_term_bytes + long_term_per_day * 365
    per_month = (in_one_year - (raw_bytes + long_term_bytes)) / 12

    suggested_raw_days = min(keep_days, SUGGESTED_RAW_DAYS)
    long_term_kept = max(0, long_term_bytes - unused_lt_bytes - stat_rows_older_suggested * bytes_per_stat)
    possible = raw_per_day * suggested_raw_days + long_term_kept
    prog.update(1.0, force=True)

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
        "unused_state_rows": unused_state_rows,
        "entities_with_history": len(state_rows),
        "oldest_state_ts": oldest_state,
        "oldest_statistic_ts": oldest_stat,
        "raw_days_covered": raw_days_covered,
        "keep_days": keep_days,
        "auto_purge": auto_purge,
        "bytes_per_state": bytes_per_state,
        "bytes_per_stat": bytes_per_stat,
        "forecast": {
            "in_one_year_bytes": int(in_one_year),
            "per_month_bytes": int(per_month),
            "raw_per_day_bytes": int(raw_per_day),
            "long_term_per_day_bytes": int(long_term_per_day),
        },
        "possible": {
            "raw_days": suggested_raw_days,
            "long_term_days": SUGGESTED_LONG_TERM_DAYS,
            "bytes": int(possible),
        },
        "unused": unused_list,
        "largest": largest[:15],
        "entities": entities,
    }
