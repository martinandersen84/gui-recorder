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
from collections.abc import Callable
import logging
import shutil
import time
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er

from . import recorder_access
from .analysis import count_states_before
from .const import DELETE_TIMEOUT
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


async def async_cleanup(
    hass: HomeAssistant,
    settings: dict,
    analysis: dict | None,
    progress: Callable[[float], None],
) -> dict[str, Any]:
    """Apply durations once. Returns a summary for the panel."""
    started = time.time()
    db_path = recorder_access.sqlite_path(hass)
    if db_path is None:
        raise RuntimeError("not_sqlite")
    keep_days = recorder_access.keep_days(hass) or 10.0
    instance = recorder_access.recorder(hass)

    known = set((analysis or {}).get("entities", {})) | set(hass.states.async_entity_ids())
    known |= set(er.async_get(hass).entities)
    raw_plan, lt_plan = plan(sorted(known), settings, entity_groups(hass), keep_days)
    total_steps = len(raw_plan) + len(lt_plan) or 1
    done_steps = 0

    raw_rows = 0
    raw_left = 0
    for days, ids in sorted(raw_plan.items()):
        cutoff = started - days * DAY
        before = await hass.async_add_executor_job(count_states_before, db_path, ids, cutoff)
        if before:
            recorder_access.purge_entities_before(hass, ids, cutoff)
            deadline = time.monotonic() + DELETE_TIMEOUT
            left = before
            while left and time.monotonic() < deadline:
                await instance.async_block_till_done()
                left = await hass.async_add_executor_job(count_states_before, db_path, ids, cutoff)
                if left:
                    await asyncio.sleep(2)
            raw_rows += before - left
            raw_left += left
        done_steps += 1
        progress(done_steps / total_steps)

    long_term_rows = 0
    for days, ids in sorted(lt_plan.items()):
        long_term_rows += await recorder_access.cut_statistics(hass, ids, started - days * DAY)
        done_steps += 1
        progress(done_steps / total_steps)

    bytes_per_state = (analysis or {}).get("bytes_per_state", 0)
    bytes_per_stat = (analysis or {}).get("bytes_per_stat", 0)
    freed = int(raw_rows * bytes_per_state + long_term_rows * bytes_per_stat)
    summary = {
        "finished_at": time.time(),
        "raw_entities": sum(len(ids) for ids in raw_plan.values()),
        "raw_rows": raw_rows,
        # Still queued in the recorder when the time limit ran out: deleted in the background.
        "raw_rows_left": raw_left,
        "long_term_entities": sum(len(ids) for ids in lt_plan.values()),
        "long_term_rows": long_term_rows,
        "freed_bytes": freed,
    }
    return summary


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
