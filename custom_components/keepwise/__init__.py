"""Keepwise: see and tune how much history Home Assistant keeps.

Stage 1 only reads the recorder database. Nothing is changed or deleted.
"""

from __future__ import annotations

import asyncio
from functools import partial
import logging
from pathlib import Path
import shutil
import time
from typing import Any

import voluptuous as vol

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.storage import Store

from .analysis import STEPS, analyze, count_states
from .settings import SETTINGS_KEY, SETTINGS_VERSION, default_settings, validate_settings
from .const import (
    DOMAIN,
    PANEL_ELEMENT,
    PANEL_ICON,
    PANEL_URL_PATH,
    STATIC_URL,
    STORAGE_KEY,
    STORAGE_VERSION,
    VERSION,
)

_LOGGER = logging.getLogger(__name__)
_FRONTEND_DIR = Path(__file__).parent / "frontend"


class KeepwiseData:
    """Runtime state shared by the websocket commands."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self.store: Store[dict] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self.analysis: dict | None = None
        self.error: str | None = None
        self.task: asyncio.Task | None = None
        self.started_at: float | None = None
        self.step: str | None = None
        self.fraction: float = 0.0
        self.settings_store: Store[dict] = Store(hass, SETTINGS_VERSION, SETTINGS_KEY)
        self.settings: dict = default_settings()
        self.settings_saved = False

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()


DELETE_TIMEOUT = 3600  # seconds to wait for the recorder before calculating again


def _recorder(hass: HomeAssistant):
    from homeassistant.components.recorder import get_instance

    return get_instance(hass)


def _sqlite_path(hass: HomeAssistant) -> str | None:
    """Return the SQLite file path, or None if the recorder uses another database."""
    instance = _recorder(hass)
    engine = getattr(instance, "engine", None)
    if engine is None or engine.dialect.name != "sqlite":
        return None
    return engine.url.database


def _file_bytes(db_path: str) -> int:
    total = 0
    for suffix in ("", "-wal", "-shm"):
        try:
            total += Path(db_path + suffix).stat().st_size
        except OSError:
            pass
    return total


def _disk(path: str) -> dict:
    usage = shutil.disk_usage(path)
    return {"total_bytes": usage.total, "free_bytes": usage.free}


async def _async_run_analysis(hass: HomeAssistant, data: KeepwiseData) -> None:
    data.error = None
    data.step = None
    data.fraction = 0.0
    try:
        db_path = _sqlite_path(hass)
        if db_path is None:
            raise RuntimeError("not_sqlite")
        instance = _recorder(hass)
        existing = set(hass.states.async_entity_ids()) | set(er.async_get(hass).entities.keys())
        file_bytes = await hass.async_add_executor_job(_file_bytes, db_path)

        def _progress(name: str, fraction: float) -> None:
            # Called from the executor thread; plain attribute writes are enough here.
            data.step = name
            data.fraction = fraction

        result = await hass.async_add_executor_job(
            partial(
                analyze,
                db_path,
                file_bytes,
                existing,
                float(instance.keep_days),
                progress=_progress,
                auto_purge=bool(getattr(instance, "auto_purge", True)),
            )
        )
        data.analysis = result
        await data.store.async_save(result)
    except Exception as err:  # noqa: BLE001 - shown in the panel
        _LOGGER.exception("Keepwise analysis failed")
        data.error = str(err)


def _recorder_settings(hass: HomeAssistant) -> dict:
    instance = _recorder(hass)
    return {
        "keep_days": getattr(instance, "keep_days", None),
        "auto_purge": getattr(instance, "auto_purge", None),
        "auto_repack": getattr(instance, "auto_repack", None),
        "sqlite": _sqlite_path(hass) is not None,
        "db_path": _sqlite_path(hass),
    }


def _current_settings(hass: HomeAssistant, data: KeepwiseData) -> dict:
    """Saved settings, or, before the first save, what Home Assistant does today."""
    if data.settings_saved:
        return data.settings
    settings = dict(data.settings)
    keep_days = getattr(_recorder(hass), "keep_days", None)
    if keep_days:
        settings["raw_days"] = float(keep_days)
    return settings


@websocket_api.websocket_command({vol.Required("type"): "keepwise/overview"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_overview(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Return the last analysis plus live values (disk, recorder settings)."""
    data: KeepwiseData = hass.data[DOMAIN]
    disk = await hass.async_add_executor_job(_disk, hass.config.config_dir)
    connection.send_result(
        msg["id"],
        {
            "version": VERSION,
            "running": data.running,
            "running_since": data.started_at if data.running else None,
            "step": data.step if data.running else None,
            "fraction": data.fraction if data.running else None,
            "steps": ["delete", *STEPS] if data.step == "delete" else list(STEPS),
            "now": time.time(),
            "error": data.error,
            "analysis": data.analysis,
            "disk": disk,
            "settings": _current_settings(hass, data),
            "settings_saved": data.settings_saved,
            "recorder": _recorder_settings(hass),
        },
    )


@websocket_api.websocket_command({vol.Required("type"): "keepwise/analyze"})
@websocket_api.require_admin
@callback
def ws_analyze(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Start a new analysis in the background (only one at a time)."""
    data: KeepwiseData = hass.data[DOMAIN]
    if not data.running:
        data.started_at = time.time()
        data.task = hass.async_create_background_task(
            _async_run_analysis(hass, data), "keepwise_analysis"
        )
    connection.send_result(msg["id"], {"running": True})


async def _async_delete_unused(hass: HomeAssistant, data: KeepwiseData, entity_ids: list[str]) -> None:
    """Delete all history of entities that no longer exist, then calculate again.

    Uses Home Assistant's own tools: recorder.purge_entities for raw values and the
    recorder's clear_statistics for long-term values.
    """
    data.error = None
    data.step = "delete"
    data.fraction = 0.0
    try:
        db_path = _sqlite_path(hass)
        if db_path is None:
            raise RuntimeError("not_sqlite")
        instance = _recorder(hass)
        total = await hass.async_add_executor_job(count_states, db_path, entity_ids)
        await hass.services.async_call(
            "recorder", "purge_entities", {"entity_id": entity_ids, "keep_days": 0}, blocking=True
        )
        # The recorder deletes in batches and queues itself again until done.
        deadline = time.monotonic() + DELETE_TIMEOUT
        while True:
            await instance.async_block_till_done()
            left = await hass.async_add_executor_job(count_states, db_path, entity_ids)
            data.fraction = 0.9 * (1 - left / total) if total else 0.9
            if left == 0 or time.monotonic() > deadline:
                break
            await asyncio.sleep(2)
        instance.async_clear_statistics(entity_ids)
        await instance.async_block_till_done()
        data.fraction = 1.0
    except Exception as err:  # noqa: BLE001 - shown in the panel
        _LOGGER.exception("Keepwise could not delete unused data")
        data.error = str(err)
        return
    data.started_at = time.time()
    await _async_run_analysis(hass, data)


@websocket_api.websocket_command(
    {vol.Required("type"): "keepwise/unused/delete", vol.Required("entity_ids"): [str]}
)
@websocket_api.require_admin
@callback
def ws_delete_unused(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Delete the history of selected unused entities (only ones that really no longer exist)."""
    data: KeepwiseData = hass.data[DOMAIN]
    if data.running:
        connection.send_error(msg["id"], "busy", "A calculation or deletion is already running")
        return
    existing = set(hass.states.async_entity_ids()) | set(er.async_get(hass).entities.keys())
    known_unused = {item["entity_id"] for item in (data.analysis or {}).get("unused", [])}
    entity_ids = sorted({e for e in msg["entity_ids"] if e in known_unused and e not in existing})
    if not entity_ids:
        connection.send_error(msg["id"], "nothing_to_delete", "None of these entities is unused")
        return
    data.started_at = time.time()
    data.task = hass.async_create_background_task(
        _async_delete_unused(hass, data, entity_ids), "keepwise_delete_unused"
    )
    connection.send_result(msg["id"], {"entity_ids": entity_ids})


@websocket_api.websocket_command({vol.Required("type"): "keepwise/settings/save", vol.Required("settings"): dict})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_save_settings(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Save durations and exceptions. Stage 2: nothing is deleted yet."""
    data: KeepwiseData = hass.data[DOMAIN]
    try:
        settings = validate_settings(msg["settings"])
    except vol.Invalid as err:
        connection.send_error(msg["id"], "invalid_settings", str(err))
        return
    data.settings = settings
    data.settings_saved = True
    await data.settings_store.async_save(settings)
    connection.send_result(msg["id"], {"settings": settings})


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    data = KeepwiseData(hass)
    data.analysis = await data.store.async_load()
    if data.analysis is not None and "entities" not in data.analysis:
        # Calculated by an older version without per-entity data: calculate again.
        data.analysis = None
    stored = await data.settings_store.async_load()
    if stored:
        try:
            data.settings = validate_settings(stored)
            data.settings_saved = True
        except vol.Invalid:
            _LOGGER.warning("Keepwise settings could not be read, using defaults")
    hass.data[DOMAIN] = data

    websocket_api.async_register_command(hass, ws_overview)
    websocket_api.async_register_command(hass, ws_analyze)
    websocket_api.async_register_command(hass, ws_save_settings)
    websocket_api.async_register_command(hass, ws_delete_unused)

    # The static route cannot be registered twice (e.g. after reloading the entry).
    if not hass.data.get(f"{DOMAIN}_static"):
        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL, str(_FRONTEND_DIR), cache_headers=False)]
        )
        hass.data[f"{DOMAIN}_static"] = True
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL_PATH,
        webcomponent_name=PANEL_ELEMENT,
        module_url=f"{STATIC_URL}/keepwise-panel.js?v={VERSION}",
        sidebar_title="Keepwise",
        sidebar_icon=PANEL_ICON,
        require_admin=True,
        config={},
    )

    # First start: analyse once so the panel has numbers.
    if data.analysis is None:
        data.started_at = time.time()
        data.task = hass.async_create_background_task(
            _async_run_analysis(hass, data), "keepwise_analysis"
        )
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    frontend.async_remove_panel(hass, PANEL_URL_PATH)
    data: KeepwiseData | None = hass.data.pop(DOMAIN, None)
    if data is not None and data.running and data.task is not None:
        data.task.cancel()
    return True


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Delete the stored analysis and settings when Keepwise is removed."""
    await Store(hass, STORAGE_VERSION, STORAGE_KEY).async_remove()
    await Store(hass, SETTINGS_VERSION, SETTINGS_KEY).async_remove()
