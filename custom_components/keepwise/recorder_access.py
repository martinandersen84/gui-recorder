"""All access to Home Assistant's recorder in one place.

Keepwise reads a few recorder attributes that are not a promised interface
(engine, keep_days, auto_purge, auto_repack). They are read here only, and a
missing attribute is reported as None instead of breaking the integration.
"""

from __future__ import annotations

import logging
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


def auto_repack(hass: HomeAssistant) -> bool | None:
    return _attribute(hass, "auto_repack")
