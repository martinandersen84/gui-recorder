"""All access to Home Assistant's recorder in one place.

Keepwise reads a few recorder attributes that are not a promised interface
(engine, keep_days, auto_purge, auto_repack). They are read here only, and a
missing attribute is reported as None instead of breaking the integration.
"""

from __future__ import annotations

import logging
import math
from pathlib import Path
from typing import Any

from homeassistant.core import HomeAssistant

_LOGGER = logging.getLogger(__name__)


def recorder(hass: HomeAssistant) -> Any:
    from homeassistant.components.recorder import get_instance  # noqa: PLC0415

    return get_instance(hass)


def _attribute(hass: HomeAssistant, name: str) -> Any:
    value = getattr(recorder(hass), name, None)
    if value is None:
        _LOGGER.debug("Recorder has no attribute %s", name)
    return value


def sqlite_path(hass: HomeAssistant) -> str | None:
    """The SQLite file path, or None if the recorder uses another database."""
    engine = _attribute(hass, "engine")
    if engine is None or engine.dialect.name != "sqlite":
        return None
    return engine.url.database


def keep_days(hass: HomeAssistant) -> float | None:
    value = _attribute(hass, "keep_days")
    return None if value is None else float(value)


def settings(hass: HomeAssistant) -> dict:
    """Recorder settings shown in the panel."""
    path = sqlite_path(hass)
    return {
        "keep_days": keep_days(hass),
        "auto_purge": _attribute(hass, "auto_purge"),
        "auto_repack": _attribute(hass, "auto_repack"),
        "sqlite": path is not None,
        "db_path": path,
    }


def migration_in_progress(hass: HomeAssistant) -> bool:
    from homeassistant.components.recorder.util import async_migration_in_progress  # noqa: PLC0415

    return async_migration_in_progress(hass)


def file_bytes(db_path: str) -> int:
    """Size of the database file plus its -wal and -shm files."""
    total = 0
    for suffix in ("", "-wal", "-shm"):
        try:
            total += Path(db_path + suffix).stat().st_size
        except OSError:
            pass
    return total


def purge_entities_before(hass: HomeAssistant, entity_ids: list[str], cutoff: float) -> None:
    """Ask the recorder to delete raw values of these entities older than cutoff.

    Uses the recorder's own purge task, which takes an exact time (so durations in
    hours work). Falls back to the recorder.purge_entities action in whole days.
    """
    from datetime import UTC, datetime  # noqa: PLC0415

    wanted = set(entity_ids)
    try:
        from homeassistant.components.recorder.tasks import PurgeEntitiesTask  # noqa: PLC0415

        recorder(hass).queue_task(
            PurgeEntitiesTask(lambda entity_id: entity_id in wanted, datetime.fromtimestamp(cutoff, UTC))
        )
    except (ImportError, TypeError):
        import math  # noqa: PLC0415
        import time  # noqa: PLC0415

        days = max(0, math.ceil((time.time() - cutoff) / 86400))
        hass.async_create_task(
            hass.services.async_call("recorder", "purge_entities", {"entity_id": entity_ids, "keep_days": days})
        )


async def cut_statistics(hass: HomeAssistant, statistic_ids: list[str], cutoff: float) -> int:
    """Delete long-term values of these statistics older than cutoff. Returns rows deleted.

    Home Assistant has no action for this, so it runs as a task inside the recorder
    thread, in small batches, like the recorder's own purge.
    """
    import asyncio  # noqa: PLC0415
    from dataclasses import dataclass  # noqa: PLC0415

    from sqlalchemy import bindparam, text  # noqa: PLC0415

    from homeassistant.components.recorder.tasks import RecorderTask  # noqa: PLC0415
    from homeassistant.components.recorder.util import session_scope  # noqa: PLC0415

    loop = asyncio.get_running_loop()
    future: asyncio.Future[int] = loop.create_future()

    @dataclass(slots=True)
    class CutStatisticsTask(RecorderTask):
        ids: list[str]
        before: float

        def run(self, instance: Any) -> None:
            deleted = 0
            try:
                with session_scope(session=instance.get_session()) as session:
                    meta = session.execute(
                        text("SELECT id FROM statistics_meta WHERE statistic_id IN :ids").bindparams(
                            bindparam("ids", expanding=True)
                        ),
                        {"ids": self.ids},
                    ).scalars().all()
                    if meta:
                        delete = text(
                            "DELETE FROM statistics WHERE id IN (SELECT id FROM statistics "
                            "WHERE metadata_id IN :meta AND start_ts < :before LIMIT 4000)"
                        ).bindparams(bindparam("meta", expanding=True))
                        while True:
                            count = session.execute(delete, {"meta": list(meta), "before": self.before}).rowcount
                            session.commit()
                            deleted += count or 0
                            if not count:
                                break
            except Exception as err:  # noqa: BLE001 - handed to the caller
                loop.call_soon_threadsafe(future.set_exception, err)
                return
            loop.call_soon_threadsafe(future.set_result, deleted)

    recorder(hass).queue_task(CutStatisticsTask(statistic_ids, cutoff))
    return await future


SWEEP_SPAN = 100_000  # state ids per round of fast delete
SWEEP_CACHE_KIB = 262_144  # SQLite page cache while fast delete runs (256 MB)


async def sweep_delete(
    hass: HomeAssistant, cutoffs: dict[str, float], start_id: int | None, end_id: int | None
) -> dict[str, Any]:
    """One round of "fast delete": go through the next SWEEP_SPAN state ids in file order.

    Deletes every raw value in that range whose entity is in cutoffs and that is older
    than the entity's cutoff (math.inf: all of it). Rows of one entity are spread over
    the whole file, so deleting them entity by entity reads and writes a different spot
    of the disk for almost every row. Going through the file in order instead touches
    each spot once and removes everything due there at the same time.
    Runs in the recorder thread with the recorder's own helpers, so its caches stay right.
    start_id None: start at the beginning (and find end_id, the last id to look at).
    """
    import asyncio  # noqa: PLC0415
    from dataclasses import dataclass  # noqa: PLC0415

    from sqlalchemy import bindparam, text  # noqa: PLC0415

    from homeassistant.components.recorder import purge  # noqa: PLC0415
    from homeassistant.components.recorder.tasks import RecorderTask  # noqa: PLC0415
    from homeassistant.components.recorder.util import session_scope  # noqa: PLC0415

    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()

    @dataclass(slots=True)
    class SweepDeleteTask(RecorderTask):
        cutoffs: dict[str, float]
        start_id: int | None
        end_id: int | None

        def run(self, instance: Any) -> None:
            try:
                with session_scope(session=instance.get_session()) as session:
                    old_cache = session.execute(text("PRAGMA cache_size")).scalar()
                    session.execute(text(f"PRAGMA cache_size = -{SWEEP_CACHE_KIB}"))
                    try:
                        result = self._round(instance, session)
                    finally:
                        session.execute(text(f"PRAGMA cache_size = {int(old_cache)}"))
            except Exception as err:  # noqa: BLE001 - handed to the caller
                loop.call_soon_threadsafe(future.set_exception, err)
                return
            loop.call_soon_threadsafe(future.set_result, result)

        def _round(self, instance: Any, session: Any) -> dict[str, Any]:
            start, end = self.start_id, self.end_id
            if start is None:
                start, end = session.execute(text("SELECT MIN(state_id), MAX(state_id) FROM states")).one()
                if start is None:
                    return {"deleted": 0, "per_entity": {}, "next_id": 1, "end_id": 0, "oldest_ts": None}
            names = dict(
                session.execute(
                    text("SELECT metadata_id, entity_id FROM states_meta WHERE entity_id IN :ids").bindparams(
                        bindparam("ids", expanding=True)
                    ),
                    {"ids": list(self.cutoffs)},
                ).all()
            )
            due = {meta: self.cutoffs[name] for meta, name in names.items()}
            stop = min(start + SWEEP_SPAN, end + 1)
            rows = session.execute(
                text(
                    "SELECT state_id, metadata_id, last_updated_ts, attributes_id FROM states "
                    "WHERE state_id >= :a AND state_id < :b"
                ),
                {"a": start, "b": stop},
            ).all()
            gone = [r for r in rows if r[1] in due and (due[r[1]] == math.inf or (r[2] is not None and r[2] < due[r[1]]))]
            step = max(1, int(getattr(instance, "max_bind_vars", 4000)))
            ids = [r[0] for r in gone]
            for k in range(0, len(ids), step):
                purge._purge_state_ids(instance, session, set(ids[k : k + step]))  # noqa: SLF001
            attributes = {r[3] for r in gone if r[3] is not None}
            if attributes:
                purge._purge_unused_attributes_ids(instance, session, attributes)  # noqa: SLF001
            per_entity: dict[str, int] = {}
            for r in gone:
                name = names.get(r[1], "?")
                per_entity[name] = per_entity.get(name, 0) + 1
            if stop > end:
                purge._purge_old_entity_ids(instance, session)  # noqa: SLF001
            oldest = min((r[2] for r in rows if r[2]), default=None)
            return {"deleted": len(ids), "per_entity": per_entity, "next_id": stop, "end_id": end, "oldest_ts": oldest}

    recorder(hass).queue_task(SweepDeleteTask(cutoffs, start_id, end_id))
    return await future


def fast_delete_available() -> bool:
    """Whether the recorder helpers fast delete relies on are there."""
    try:
        from homeassistant.components.recorder import purge  # noqa: PLC0415
    except ImportError:
        return False
    return all(hasattr(purge, n) for n in ("_purge_state_ids", "_purge_unused_attributes_ids", "_purge_old_entity_ids"))


async def sweep_all(
    hass: HomeAssistant,
    cutoffs: dict[str, float],
    on_round: Any,
    newest_cutoff: float | None = None,
) -> int:
    """Fast delete through the whole file, round by round. Returns rows deleted.

    on_round(result, share_done) is called after each round. newest_cutoff: stop once a
    whole round is newer than every cutoff (only history after that).
    """
    result = await sweep_delete(hass, cutoffs, None, None)
    first, end = result["next_id"] - SWEEP_SPAN, result["end_id"]
    deleted = 0
    while True:
        deleted += result["deleted"]
        span = max(1, end - first + 1)
        on_round(result, min(1.0, (result["next_id"] - first) / span))
        if result["next_id"] > end:
            break
        oldest = result.get("oldest_ts")
        if newest_cutoff is not None and oldest is not None and oldest > newest_cutoff:
            break
        result = await sweep_delete(hass, cutoffs, result["next_id"], end)
    return deleted


def auto_repack(hass: HomeAssistant) -> bool | None:
    return _attribute(hass, "auto_repack")
