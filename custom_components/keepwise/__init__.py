"""Keepwise: see and tune how much history Home Assistant keeps.

Reads the recorder database to show what takes space, stores durations and
exceptions, and deletes unused data (history of entities that no longer exist)
on request, using Home Assistant's own recorder tools.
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

from homeassistant.components import frontend, panel_custom, persistent_notification, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.core import CoreState, HomeAssistant, callback
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store
from homeassistant.helpers.typing import ConfigType
from homeassistant.loader import async_get_integration

from . import recorder_access
from .analysis import FORMAT_VERSION, STEPS, Analysis, analyze, count_states
from .const import (
    ANALYSIS_MAX_AGE,
    DELETE_TIMEOUT,
    DOMAIN,
    PANEL_ELEMENT,
    PANEL_ICON,
    PANEL_URL_PATH,
    STATIC_URL,
    STORAGE_KEY,
    STORAGE_VERSION,
)
from .settings import SETTINGS_KEY, SETTINGS_VERSION, default_settings, validate_settings
from .usage import dashboard_entity_ids, energy_statistic_ids, existing_entity_ids, failing_integrations

_LOGGER = logging.getLogger(__name__)
_FRONTEND_DIR = Path(__file__).parent / "frontend"

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

type KeepwiseConfigEntry = ConfigEntry[KeepwiseData]


class KeepwiseData:
    """Runtime state of the loaded config entry, shared by the websocket commands."""

    def __init__(self, hass: HomeAssistant, version: str) -> None:
        self.version = version
        self.store: Store[dict] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self.analysis: Analysis | None = None
        self.error: str | None = None
        self.task: asyncio.Task | None = None
        self.started_at: float | None = None
        self.step: str | None = None
        self.fraction: float = 0.0
        self.steps: list[str] = list(STEPS)
        self.settings_store: Store[dict] = Store(hass, SETTINGS_VERSION, SETTINGS_KEY)
        self.settings: dict = default_settings()
        self.settings_saved = False

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def start(self, hass: HomeAssistant, job, name: str) -> None:
        """Run one background job (analysis or deletion) at a time."""
        self.started_at = time.time()
        self.error = None
        self.step = None
        self.fraction = 0.0
        self.task = hass.async_create_background_task(job, name)


def _data(hass: HomeAssistant) -> KeepwiseData | None:
    """Runtime data of the loaded Keepwise entry, or None if it is not loaded."""
    for entry in hass.config_entries.async_entries(DOMAIN):
        if entry.state is ConfigEntryState.LOADED:
            return entry.runtime_data
    return None


def _disk(path: str) -> dict:
    usage = shutil.disk_usage(path)
    return {"total_bytes": usage.total, "free_bytes": usage.free}


# ----- Analysis -----


async def _async_wait_for_recorder(hass: HomeAssistant) -> None:
    """Wait until the recorder is ready and no schema migration is running."""
    await recorder_access.recorder(hass).async_db_ready
    while recorder_access.migration_in_progress(hass):
        await asyncio.sleep(30)


async def _async_run_analysis(hass: HomeAssistant, data: KeepwiseData, exact: bool = False) -> None:
    data.steps = list(STEPS)
    data.step = None
    data.fraction = 0.0
    try:
        await _async_wait_for_recorder(hass)
        db_path = recorder_access.sqlite_path(hass)
        if db_path is None:
            raise RuntimeError("not_sqlite")
        file_bytes = await hass.async_add_executor_job(recorder_access.file_bytes, db_path)

        def _progress(name: str, fraction: float) -> None:
            # Called from the executor thread; plain attribute writes are enough here.
            data.step = name
            data.fraction = fraction

        recorder_settings = recorder_access.settings(hass)
        result = await hass.async_add_executor_job(
            partial(
                analyze,
                db_path,
                file_bytes,
                existing_entity_ids(hass),
                recorder_settings["keep_days"] or 10.0,
                progress=_progress,
                auto_purge=recorder_settings["auto_purge"] is not False,
                exact=exact,
            )
        )
        # Mark unused data that something may still need.
        energy = await energy_statistic_ids(hass)
        on_dashboards = await dashboard_entity_ids(hass, [u["entity_id"] for u in result["unused"]])
        for item in result["unused"]:
            item["energy"] = item["entity_id"] in energy
            item["dashboard"] = item["entity_id"] in on_dashboards
        data.analysis = result
        await data.store.async_save(result)
    except Exception as err:  # noqa: BLE001 - shown in the panel
        _LOGGER.exception("Keepwise analysis failed")
        data.error = str(err)


# ----- Deleting unused data -----


async def _async_delete_unused(
    hass: HomeAssistant, data: KeepwiseData, entity_ids: list[str], backup: bool
) -> None:
    """Optionally back up, delete all history of entities that no longer exist, calculate again.

    Uses Home Assistant's own tools: backup.create_automatic, recorder.purge_entities
    for raw values and the recorder's clear_statistics for long-term values.
    """
    data.steps = (["backup"] if backup else []) + ["delete", *STEPS]
    try:
        if backup:
            data.step = "backup"
            # Waits until the backup is finished; raises if it fails.
            await hass.services.async_call("backup", "create_automatic", blocking=True)
        data.step = "delete"
        data.fraction = 0.0
        db_path = recorder_access.sqlite_path(hass)
        if db_path is None:
            raise RuntimeError("not_sqlite")
        instance = recorder_access.recorder(hass)
        total = await hass.async_add_executor_job(count_states, db_path, entity_ids)
        _LOGGER.info("Keepwise deletes unused data of %d entities: %s", len(entity_ids), ", ".join(entity_ids))
        await hass.services.async_call(
            "recorder", "purge_entities", {"entity_id": entity_ids, "keep_days": 0}, blocking=True
        )
        # The recorder deletes in batches and queues itself again until done.
        deadline = time.monotonic() + DELETE_TIMEOUT
        left = total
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

    persistent_notification.async_create(
        hass,
        f"Keepwise deleted the history of {len(entity_ids)} entities that no longer exist:\n\n"
        + "\n".join(f"- {entity_id}" for entity_id in entity_ids),
        title="Keepwise: unused data deleted",
        notification_id="keepwise_deleted",
    )
    await _async_run_analysis(hass, data)
    if left:
        _LOGGER.warning("Keepwise: %d raw entries were not deleted within the time limit", left)
        data.error = f"delete_incomplete:{left}"


# ----- Websocket commands -----


def _current_settings(hass: HomeAssistant, data: KeepwiseData) -> dict:
    """Saved settings, or, before the first save, what Home Assistant does today."""
    if data.settings_saved:
        return data.settings
    settings = dict(data.settings)
    keep_days = recorder_access.keep_days(hass)
    if keep_days:
        settings["raw_days"] = keep_days
    return settings


def _progress(data: KeepwiseData) -> dict:
    return {
        "running": data.running,
        "running_since": data.started_at if data.running else None,
        "step": data.step if data.running else None,
        "fraction": data.fraction if data.running else None,
        "steps": data.steps,
        "now": time.time(),
        "error": data.error,
    }


@websocket_api.websocket_command({vol.Required("type"): "keepwise/overview"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_overview(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Return the last analysis plus live values (disk, recorder settings)."""
    if (data := _data(hass)) is None:
        connection.send_error(msg["id"], "not_loaded", "Keepwise is not loaded")
        return
    disk = await hass.async_add_executor_job(_disk, hass.config.config_dir)
    connection.send_result(
        msg["id"],
        {
            **_progress(data),
            "version": data.version,
            "analysis": data.analysis,
            "disk": disk,
            "settings": _current_settings(hass, data),
            "settings_saved": data.settings_saved,
            "recorder": recorder_access.settings(hass),
        },
    )


@websocket_api.websocket_command({vol.Required("type"): "keepwise/progress"})
@websocket_api.require_admin
@callback
def ws_progress(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Only the progress of a running job, without the analysis (cheap to poll)."""
    if (data := _data(hass)) is None:
        connection.send_error(msg["id"], "not_loaded", "Keepwise is not loaded")
        return
    connection.send_result(msg["id"], _progress(data))


@websocket_api.websocket_command(
    {vol.Required("type"): "keepwise/analyze", vol.Optional("exact", default=False): bool}
)
@websocket_api.require_admin
@callback
def ws_analyze(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Start a new analysis in the background (only one job at a time)."""
    if (data := _data(hass)) is None:
        connection.send_error(msg["id"], "not_loaded", "Keepwise is not loaded")
        return
    if not data.running:
        data.start(hass, _async_run_analysis(hass, data, msg["exact"]), "keepwise_analysis")
    connection.send_result(msg["id"], {"running": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "keepwise/unused/delete",
        vol.Required("entity_ids"): [str],
        vol.Optional("include_energy", default=False): bool,
        vol.Optional("backup", default=False): bool,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_delete_unused(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Delete the history of selected unused entities, after several safety checks."""
    if (data := _data(hass)) is None:
        connection.send_error(msg["id"], "not_loaded", "Keepwise is not loaded")
        return
    if data.running:
        connection.send_error(msg["id"], "busy", "A calculation or deletion is already running")
        return
    if hass.state is not CoreState.running or recorder_access.migration_in_progress(hass):
        connection.send_error(msg["id"], "not_started", "Home Assistant has not finished starting")
        return
    if failing := failing_integrations(hass):
        # Their entities may be missing right now and look unused.
        connection.send_error(msg["id"], "integrations_failing", ", ".join(failing))
        return
    if data.analysis is None or time.time() - data.analysis["generated_at"] > ANALYSIS_MAX_AGE:
        connection.send_error(msg["id"], "analysis_old", "The calculation is older than 24 hours")
        return
    if msg["backup"] and "backup" not in hass.config.components:
        connection.send_error(msg["id"], "no_backup", "The backup integration is not loaded")
        return

    existing = existing_entity_ids(hass)
    known_unused = {item["entity_id"] for item in data.analysis["unused"]}
    energy = set() if msg["include_energy"] else await energy_statistic_ids(hass)
    entity_ids = sorted(
        {e for e in msg["entity_ids"] if e in known_unused and e not in existing and e not in energy}
    )
    if not entity_ids:
        connection.send_error(msg["id"], "nothing_to_delete", "None of these entities can be deleted")
        return
    data.start(hass, _async_delete_unused(hass, data, entity_ids, msg["backup"]), "keepwise_delete_unused")
    connection.send_result(msg["id"], {"entity_ids": entity_ids})


@websocket_api.websocket_command({vol.Required("type"): "keepwise/settings/save", vol.Required("settings"): dict})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_save_settings(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Save durations and exceptions. They are not applied yet (nightly cleanup comes later)."""
    if (data := _data(hass)) is None:
        connection.send_error(msg["id"], "not_loaded", "Keepwise is not loaded")
        return
    try:
        settings = validate_settings(msg["settings"])
    except vol.Invalid as err:
        connection.send_error(msg["id"], "invalid_settings", str(err))
        return
    data.settings = settings
    data.settings_saved = True
    await data.settings_store.async_save(settings)
    connection.send_result(msg["id"], {"settings": settings})


# ----- Setup -----


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register what lives as long as Home Assistant runs: commands and files."""
    for command in (ws_overview, ws_progress, ws_analyze, ws_save_settings, ws_delete_unused):
        websocket_api.async_register_command(hass, command)
    await hass.http.async_register_static_paths(
        [StaticPathConfig(STATIC_URL, str(_FRONTEND_DIR), cache_headers=False)]
    )
    return True


async def async_setup_entry(hass: HomeAssistant, entry: KeepwiseConfigEntry) -> bool:
    version = str((await async_get_integration(hass, DOMAIN)).version)
    data = KeepwiseData(hass, version)
    data.analysis = await data.store.async_load()
    if data.analysis is not None and data.analysis.get("format") != FORMAT_VERSION:
        # Calculated by an older version: calculate again.
        data.analysis = None
    stored = await data.settings_store.async_load()
    if stored:
        try:
            data.settings = validate_settings(stored)
            data.settings_saved = True
        except vol.Invalid:
            _LOGGER.warning("Keepwise settings could not be read, using defaults")
    entry.runtime_data = data

    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL_PATH,
        webcomponent_name=PANEL_ELEMENT,
        module_url=f"{STATIC_URL}/keepwise-panel.js?v={version}",
        sidebar_title="Keepwise",
        sidebar_icon=PANEL_ICON,
        require_admin=True,
        config={},
    )

    # First start: analyse once so the panel has numbers. Not while Home Assistant
    # starts: the recorder is busy then, and entities that are not loaded yet
    # would look unused.
    if data.analysis is None:

        @callback
        def _start(_hass: HomeAssistant) -> None:
            if not data.running:
                data.start(hass, _async_run_analysis(hass, data), "keepwise_analysis")

        entry.async_on_unload(async_at_started(hass, _start))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: KeepwiseConfigEntry) -> bool:
    frontend.async_remove_panel(hass, PANEL_URL_PATH)
    data = entry.runtime_data
    if data.running and data.task is not None:
        data.task.cancel()
    return True


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Delete the stored analysis and settings when Keepwise is removed."""
    await Store(hass, STORAGE_VERSION, STORAGE_KEY).async_remove()
    await Store(hass, SETTINGS_VERSION, SETTINGS_KEY).async_remove()
