"""Nightly cleanup: apply the durations and exceptions.

Raw values: Home Assistant's own purge keeps everything for purge_keep_days (the
longest raw duration, see recorder_config). Keepwise deletes what should be kept
shorter, entity by entity, with the recorder's purge.

Long-term values: Home Assistant keeps them forever and has no setting for it.
Keepwise deletes those older than the duration that applies, inside the recorder.

The file itself shrinks when it is repacked: by Home Assistant once a month, or by
Keepwise after a cleanup when "Shrink file" is on and there is enough free space.
"""

from __future__ import annotations

import asyncio
from collections import defaultdict
from collections.abc import Awaitable, Callable
import logging
import shutil
import time
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er

from . import recorder_access
from .analysis import count_statistics_before, count_states_before
from .const import DELETE_POLL, DELETE_STALL
from .settings import effective

_LOGGER = logging.getLogger(__name__)
DAY = 86400
# At night, shrink the file only when a cleanup freed at least this much (bytes, share of the file).
REPACK_MIN_BYTES = 1_000_000_000
REPACK_MIN_SHARE = 0.2


def entity_groups(hass: HomeAssistant) -> dict[str, dict]:
    """Device, area and labels of every entity in the entity registry."""
    devices = dr.async_get(hass)
    groups: dict[str, dict] = {}
    for entry in er.async_get(hass).entities.values():
        device = devices.async_get(entry.device_id) if entry.device_id else None
        groups[entry.entity_id] = {
            "device": entry.device_id,
            "area": entry.area_id or (device.area_id if device else None),
            "labels": sorted(set(entry.labels) | (set(device.labels) if device else set())),
        }
    return groups


def plan(entity_ids: list[str], settings: dict, groups: dict[str, dict], keep_days: float) -> tuple[dict, dict]:
    """Which entities get which duration.

    Returns ({raw days: [entity ids]} for raw values shorter than keep_days,
             {long-term days: [entity ids]} for long-term values that are not forever).
    """
    settings = {**settings, "_index": {(e["kind"], e["id"]): e for e in settings.get("exceptions", [])}}
    raw: dict[float, list[str]] = defaultdict(list)
    long_term: dict[float, list[str]] = defaultdict(list)
    for entity_id in entity_ids:
        g = groups.get(entity_id, {})
        raw_days = effective(entity_id, "raw_days", settings, g)
        if raw_days < keep_days - 1e-9:
            raw[raw_days].append(entity_id)
        lt_days = effective(entity_id, "long_term_days", settings, g)
        if lt_days > 0:
            long_term[lt_days].append(entity_id)
    return dict(raw), dict(long_term)


def batch_notes(note: Callable[[str], None], per_entity: dict[str, int], left: int) -> None:
    """Log lines for one round of fast delete: the entities with the most rows, then what is left."""
    top = sorted(per_entity.items(), key=lambda x: -x[1])
    for entity_id, rows in top[:6]:
        note(f"{entity_id}: {rows:,} entries deleted")
    if len(top) > 6:
        note(f"… and {len(top) - 6} more entities")
    note(f"{left:,} entries left")


def poll_notes(note: Callable[[str], None], start: int) -> Callable[[int], None]:
    """Log lines while Home Assistant deletes in the background: what went since the last look."""
    last = [start]

    def _on(left: int) -> None:
        gone = last[0] - left
        last[0] = left
        if gone > 0:
            note(f"{gone:,} entries deleted in the last {DELETE_POLL} s · {left:,} left")
        else:
            note(f"Home Assistant is still working · {left:,} entries left")

    return _on


async def wait_while_deleting(count: Callable[[], Awaitable[int]], start: int, on_left: Callable[[int], None]) -> int:
    """Wait while the recorder deletes in the background. Returns the rows left.

    Keeps waiting as long as rows go away; stops when nothing changed for DELETE_STALL seconds.
    """
    left = start
    changed = time.monotonic()
    while left:
        await asyncio.sleep(DELETE_POLL)
        now_left = await count()
        if now_left < left:
            changed = time.monotonic()
        left = now_left
        on_left(left)
        if left and time.monotonic() - changed > DELETE_STALL:
            _LOGGER.warning("Keepwise: deleting made no progress for %d s, %d rows left", DELETE_STALL, left)
            break
    return left


async def async_cleanup(
    hass: HomeAssistant,
    settings: dict,
    analysis: dict | None,
    progress: Callable[[float], None],
    *,
    fast: bool = False,
    rows_left: Callable[[int], None] | None = None,
    note: Callable[[str], None] | None = None,
    rows_total: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """Apply durations once, completely. Returns a summary for the panel.

    fast: delete in large rounds inside the recorder (needs the recorder's helpers);
    otherwise Home Assistant's own purge does it, in its small rounds.
    """
    started = time.time()
    db_path = recorder_access.sqlite_path(hass)
    if db_path is None:
        raise RuntimeError("not_sqlite")
    keep_days = recorder_access.keep_days(hass) or 10.0
    instance = recorder_access.recorder(hass)
    fast = fast and recorder_access.fast_delete_available()
    report = rows_left or (lambda _left: None)
    say = note or (lambda _text: None)

    known = set((analysis or {}).get("entities", {})) | set(hass.states.async_entity_ids())
    known |= set(er.async_get(hass).entities)
    raw_plan, lt_plan = plan(sorted(known), settings, entity_groups(hass), keep_days)

    # Count first, so the progress is about rows, not about groups.
    groups = []
    say("Counting the entries to delete…")
    for days, ids in sorted(raw_plan.items()):
        cutoff = started - days * DAY
        before = await hass.async_add_executor_job(count_states_before, db_path, ids, cutoff)
        groups.append((ids, cutoff, before, days))
    total = sum(g[2] for g in groups)
    if rows_total:
        rows_total(total)
    say(f"{total:,} entries to delete in {len([g for g in groups if g[2]])} groups")
    lt_share = 0.1 if lt_plan else 0.0
    done = 0
    report(total)

    def _show(left_here: int, before_here: int) -> None:
        now_done = done + before_here - left_here
        report(max(0, total - now_done))
        progress((1 - lt_share) * (now_done / total if total else 1))

    raw_rows = 0
    raw_left = 0
    if fast and total:
        # One pass through the file for all groups (see recorder_access.sweep_delete).
        say("Fast delete: going through the database file in order")
        cutoffs = {e: cutoff for ids, cutoff, before, _days in groups if before for e in ids}
        gone = 0

        def _round(result: dict, _share: float) -> None:
            nonlocal gone
            gone += result["deleted"]
            report(max(0, total - gone))
            progress((1 - lt_share) * min(1.0, gone / total))
            if result["deleted"]:
                batch_notes(say, result["per_entity"], max(0, total - gone))

        await recorder_access.sweep_all(hass, cutoffs, _round, max(cutoffs.values(), default=None))
        raw_rows = gone
        groups = []
    for ids, cutoff, before, days in groups:
        if not before:
            continue
        say(f"Older than {days:g} days: {len(ids):,} entities, {before:,} entries")
        left = before
        recorder_access.purge_entities_before(hass, ids, cutoff)
        await instance.async_block_till_done()
        say("Home Assistant deletes them now, in its own small rounds")

        async def _count(ids=ids, cutoff=cutoff) -> int:
            return await hass.async_add_executor_job(count_states_before, db_path, ids, cutoff)

        first = await _count()
        tell = poll_notes(say, first)

        def _on(x: int, b: int = before, tell: Callable[[int], None] = tell) -> None:
            _show(x, b)
            tell(x)

        left = await wait_while_deleting(_count, first, _on)
        if left:
            say(f"No progress for {DELETE_STALL // 60} minutes: {left:,} entries stay for now")
        raw_rows += before - left
        raw_left += left
        done += before
        _show(0, 0)

    long_term_rows = 0
    for k, (days, ids) in enumerate(sorted(lt_plan.items()), 1):
        cut = await recorder_access.cut_statistics(hass, ids, started - days * DAY)
        long_term_rows += cut
        say(f"Long-term values older than {days:g} days: {cut:,} rows of {len(ids):,} entities deleted")
        progress(1 - lt_share + lt_share * k / len(lt_plan))

    bytes_per_state = (analysis or {}).get("bytes_per_state", 0)
    bytes_per_stat = (analysis or {}).get("bytes_per_stat", 0)
    freed = int(raw_rows * bytes_per_state + long_term_rows * bytes_per_stat)
    return {
        "finished_at": time.time(),
        "raw_entities": sum(len(ids) for ids in raw_plan.values()),
        "raw_rows": raw_rows,
        # Still left when deleting stopped making progress.
        "raw_rows_left": raw_left,
        "long_term_entities": sum(len(ids) for ids in lt_plan.values()),
        "long_term_rows": long_term_rows,
        "fast": fast,
        "freed_bytes": freed,
    }


async def async_due(hass: HomeAssistant, settings: dict, analysis: dict) -> dict[str, Any]:
    """What the saved durations say should be gone but is still in the database.

    Counted from the database itself, so an interrupted cleanup shows up in the next scan
    and can be finished from the panel.
    """
    db_path = recorder_access.sqlite_path(hass)
    if db_path is None:
        return {"raw_rows": 0, "long_term_rows": 0, "for": durations_key(settings)}
    now = time.time()
    keep_days = recorder_access.keep_days(hass) or 10.0
    known = set(analysis.get("entities", {})) | set(hass.states.async_entity_ids()) | set(er.async_get(hass).entities)
    raw_plan, lt_plan = plan(sorted(known), settings, entity_groups(hass), keep_days)
    raw = 0
    for days, ids in raw_plan.items():
        raw += await hass.async_add_executor_job(count_states_before, db_path, ids, now - days * DAY)
    long_term = 0
    for days, ids in lt_plan.items():
        long_term += await hass.async_add_executor_job(count_statistics_before, db_path, ids, now - days * DAY)
    return {"raw_rows": raw, "long_term_rows": long_term, "for": durations_key(settings)}


def durations_key(settings: dict) -> list:
    """The parts of the settings that decide what gets deleted."""
    return [settings.get("raw_days"), settings.get("long_term_days"), settings.get("exceptions") or []]


async def async_repack(hass: HomeAssistant, expected_bytes: int) -> bool:
    """Ask the recorder to rewrite the file compactly, if there is room for the copy.

    SQLite writes a compact copy of the data first and then writes it back through
    its journal: for a moment that needs up to twice the size of what is left.
    """
    free = (await hass.async_add_executor_job(shutil.disk_usage, hass.config.config_dir)).free
    if free < expected_bytes * 2:
        _LOGGER.warning("Keepwise: not enough free space to shrink the database file now")
        return False
    keep_days = recorder_access.keep_days(hass) or 10
    await hass.services.async_call("recorder", "purge", {"keep_days": int(keep_days), "repack": True})
    return True
