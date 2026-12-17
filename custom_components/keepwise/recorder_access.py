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
