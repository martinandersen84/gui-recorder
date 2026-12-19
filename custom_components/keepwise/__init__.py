"""Keepwise: see and tune how much history Home Assistant keeps.

Reads the recorder database to show what takes space, stores durations and
exceptions, applies them every night, and deletes unused data (history of entities
that no longer exist) on request. Raw values are deleted with Home Assistant's own
recorder tools; long-term values, which Home Assistant keeps forever, are cut by a
task inside the recorder. purge_keep_days is managed in keepwise_recorder.yaml.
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
from homeassistant.helpers import config_validation as cv, issue_registry as ir
from homeassistant.helpers.event import async_track_time_change
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store
from homeassistant.helpers.typing import ConfigType
from homeassistant.loader import async_get_integration

from . import recorder_access, recorder_config
from .analysis import FORMAT_VERSION, STEPS, Analysis, analyze, count_states
from .cleanup import REPACK_MIN_BYTES, REPACK_MIN_SHARE, async_cleanup, async_repack
from .const import (
    ANALYSIS_MAX_AGE,
    DELETE_TIMEOUT,
    DOMAIN,
    PANEL_ELEMENT,
    PANEL_ICON,
    PANEL_URL_PATH,
    NIGHTLY_HOUR,
    NIGHTLY_MINUTE,
    STATE_KEY,
    STATIC_URL,
    STORAGE_KEY,
    STORAGE_VERSION,
)
from .settings import SETTINGS_KEY, SETTINGS_VERSION, default_settings, longest_raw_days, validate_settings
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
        self.state_store: Store[dict] = Store(hass, STORAGE_VERSION, STATE_KEY)
        self.last_cleanup: dict | None = None
        # Recorder settings in configuration.yaml: "managed", "manual" or None (not checked yet).
        self.config_state: str | None = None
        self.config_reason = ""
        self.required_keep_days: int | None = None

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


# ----- Recorder settings in configuration.yaml -----


async def _async_config_errors(hass: HomeAssistant) -> list[str]:
    from homeassistant.helpers.check_config import async_check_ha_config_file  # noqa: PLC0415

    result = await async_check_ha_config_file(hass)
    return [str(err) for err in result.errors]


async def _async_take_over_config(hass: HomeAssistant, data: KeepwiseData) -> None:
    """Point the recorder section to keepwise_recorder.yaml (once), safely."""
    config_dir = hass.config.config_dir
    if await hass.async_add_executor_job(recorder_config.is_managed, config_dir):
        data.config_state = "managed"
    elif await _async_config_errors(hass):
        data.config_state, data.config_reason = "manual", "configuration.yaml has errors"
    else:
        result = await hass.async_add_executor_job(
            recorder_config.take_over, config_dir, recorder_access.keep_days(hass)
        )
        if result.state == "taken_over":
            if errors := await _async_config_errors(hass):
                await hass.async_add_executor_job(recorder_config.undo_take_over, config_dir)
                data.config_state, data.config_reason = "manual", f"check failed: {errors[0]}"
            else:
                _LOGGER.info("Keepwise now manages the recorder settings (from %s)", result.source)
                data.config_state = "managed"
        else:
            data.config_state, data.config_reason = result.state, result.reason
    if data.config_state == "manual":
        _LOGGER.warning("Keepwise cannot manage the recorder settings: %s", data.config_reason)
    await _async_sync_keep_days(hass, data)


async def _async_sync_keep_days(hass: HomeAssistant, data: KeepwiseData) -> None:
    """Write purge_keep_days = longest raw duration; flag a restart if it is not active yet."""
    if not data.settings_saved:
        data.required_keep_days = None
    else:
        data.required_keep_days = recorder_config.required_keep_days([longest_raw_days(data.settings)])
        if data.config_state == "managed":
            await hass.async_add_executor_job(
                recorder_config.write_keep_days, hass.config.config_dir, data.required_keep_days
            )
    running = recorder_access.keep_days(hass)
    needed = data.required_keep_days
    if needed is not None and running is not None and int(running) != needed:
        ir.async_create_issue(
            hass,
            DOMAIN,
            "restart_required" if data.config_state == "managed" else "keep_days_manual",
            is_fixable=False,
            severity=ir.IssueSeverity.WARNING,
            translation_key="restart_required" if data.config_state == "managed" else "keep_days_manual",
            translation_placeholders={"days": str(needed), "current": str(int(running))},
        )
    else:
        ir.async_delete_issue(hass, DOMAIN, "restart_required")
        ir.async_delete_issue(hass, DOMAIN, "keep_days_manual")


def _restart_needed(hass: HomeAssistant, data: KeepwiseData) -> bool:
    running = recorder_access.keep_days(hass)
    return data.required_keep_days is not None and running is not None and int(running) != data.required_keep_days


# ----- Analysis -----


async def _async_wait_for_recorder(hass: HomeAssistant) -> None:
    """Wait until the recorder is ready and no schema migration is running."""
    await recorder_access.recorder(hass).async_db_ready
    while recorder_access.migration_in_progress(hass):
        await asyncio.sleep(30)


async def _async_run_analysis(
    hass: HomeAssistant, data: KeepwiseData, exact: bool = False, notify: bool = False
) -> None:
    """Scan the database. Notify when done: on the first scan and for scans started in the panel."""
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
        first = data.analysis is None
        data.analysis = result
        await data.store.async_save(result)
        if first or notify:
            persistent_notification.async_create(
                hass,
                "Keepwise has finished scanning your database. Open [Keepwise](/keepwise) to see where the space goes and set it up.",
                title="Keepwise: scan complete",
                notification_id="keepwise_scan",
            )
    except Exception as err:  # noqa: BLE001 - shown in the panel
        _LOGGER.exception("Keepwise analysis failed")
        data.error = str(err)


# ----- Saving and cleaning up -----


async def _async_delete_entities(hass: HomeAssistant, data: KeepwiseData, entity_ids: list[str]) -> int:
    """Delete all history of entities that no longer exist. Returns raw rows left over.

    Uses Home Assistant's own tools: recorder.purge_entities for raw values and the
    recorder's clear_statistics for long-term values.
    """
    db_path = recorder_access.sqlite_path(hass)
    if db_path is None:
        raise RuntimeError("not_sqlite")
    instance = recorder_access.recorder(hass)
    total = await hass.async_add_executor_job(count_states, db_path, entity_ids)
    _LOGGER.info("Keepwise deletes leftover data of %d entities: %s", len(entity_ids), ", ".join(entity_ids))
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
    persistent_notification.async_create(
        hass,
        f"Keepwise deleted the history of {len(entity_ids)} entities that no longer exist:\n\n"
        + "\n".join(f"- {entity_id}" for entity_id in entity_ids),
        title="Keepwise: leftover data deleted",
        notification_id="keepwise_deleted",
    )
    return left


def _is_custom(settings: dict) -> bool:
    """Anything different from Home Assistant's defaults needs Keepwise's nightly cleanup."""
    return settings["raw_days"] != 10 or settings["long_term_days"] != 0 or bool(settings.get("exceptions"))


async def _async_backup_with_database(hass: HomeAssistant) -> None:
    """Create a backup before a cleanup: always with the database.

    Uses the locations, password, apps and folders of the automatic backup
    settings, but never leaves out the database, which is what gets cleaned up.
    """
    from homeassistant.components.backup import async_get_manager  # noqa: PLC0415

    manager = async_get_manager(hass)
    cfg = manager.config.data.create_backup
    agent_ids = list(cfg.agent_ids)
    if not agent_ids:
        raise RuntimeError("no_backup_location")
    await manager.async_create_backup(
        agent_ids=agent_ids,
        include_addons=cfg.include_addons,
        include_all_addons=cfg.include_all_addons,
        include_database=True,
        include_folders=cfg.include_folders,
        include_homeassistant=True,
        name="Keepwise: before cleanup",
        password=cfg.password,
    )


async def _async_apply_job(
    hass: HomeAssistant,
    data: KeepwiseData,
    *,
    backup: bool = False,
    leftover_ids: list[str] | None = None,
    durations: bool = True,
    shrink: bool | None = None,
    nightly: bool = False,
) -> None:
    """Back up, delete leftover data, apply durations, shrink the file, calculate again.

    shrink None means: only if the cleanup freed a lot (used at night).
    If the backup fails, nothing is deleted.
    """
    leftover_ids = leftover_ids or []
    data.steps = (
        (["backup"] if backup else [])
        + (["delete"] if leftover_ids else [])
        + (["cleanup"] if durations else [])
        + (["shrink"] if shrink is not False else [])
        + list(STEPS)
    )
    analysis = data.analysis or {}
    file_before = analysis.get("file_bytes", 0)
    freed = 0
    summary: dict[str, Any] = {"nightly": nightly}
    try:
        await _async_wait_for_recorder(hass)
        if backup:
            data.step = "backup"
            try:
                await _async_backup_with_database(hass)
            except Exception as err:
                raise RuntimeError(f"backup_failed:{err}") from err
        if leftover_ids:
            data.step, data.fraction = "delete", 0.0
            by_id = {u["entity_id"]: u for u in analysis.get("unused", [])}
            left = await _async_delete_entities(hass, data, leftover_ids)
            freed += sum(by_id.get(e, {}).get("bytes", 0) for e in leftover_ids)
            summary["leftover_entities"] = len(leftover_ids)
            if left:
                _LOGGER.warning("Keepwise: %d raw entries were not deleted within the time limit", left)
        if durations:
            data.step, data.fraction = "cleanup", 0.0

            def _progress(fraction: float) -> None:
                data.fraction = fraction

            result = await async_cleanup(hass, data.settings, data.analysis, _progress)
            freed += result["freed_bytes"]
            summary.update({k: v for k, v in result.items() if k != "freed_bytes"})
        used = analysis.get("used_bytes", 0)
        if shrink is None:
            shrink = freed >= REPACK_MIN_BYTES or (used and freed >= REPACK_MIN_SHARE * used)
        summary["shrunk"] = False
        if shrink and (freed > 0 or analysis.get("free_in_file_bytes", 0) > 0):
            data.step, data.fraction = "shrink", 0.0
            expected = max(0, used - freed)
            if await async_repack(hass, expected):
                await recorder_access.recorder(hass).async_block_till_done()
                summary["shrunk"] = True
    except Exception as err:  # noqa: BLE001 - shown in the panel
        _LOGGER.exception("Keepwise cleanup failed")
        data.error = str(err)
        data.last_cleanup = {"finished_at": time.time(), "error": str(err), "nightly": nightly}
        await data.state_store.async_save({"last_cleanup": data.last_cleanup})
        return
    data.started_at = time.time()
    await _async_run_analysis(hass, data)
    if summary["shrunk"] and data.analysis:
        freed = max(freed, file_before - data.analysis["file_bytes"])
    summary.update({"finished_at": time.time(), "freed_bytes": int(freed)})
    data.last_cleanup = summary
    await data.state_store.async_save({"last_cleanup": summary})
    _LOGGER.info("Keepwise cleanup: %s", summary)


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
    recorder_settings = recorder_access.settings(hass)
    db_path = recorder_settings["db_path"]
    # Size of the file right now, also before the first analysis (shown while scanning).
    db_file = await hass.async_add_executor_job(recorder_access.file_bytes, db_path) if db_path else None
    connection.send_result(
        msg["id"],
        {
            **_progress(data),
            "version": data.version,
            "analysis": data.analysis,
            "disk": disk,
            "settings": _current_settings(hass, data),
            "settings_saved": data.settings_saved,
            "recorder": recorder_settings,
            "db_file_bytes": db_file,
            "config": {"state": data.config_state, "reason": data.config_reason, "file": recorder_config.MANAGED_FILE},
            "required_keep_days": data.required_keep_days,
            "restart_needed": _restart_needed(hass, data),
            "last_cleanup": data.last_cleanup,
            "nightly_at": f"{NIGHTLY_HOUR:02d}:{NIGHTLY_MINUTE:02d}",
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
        data.start(hass, _async_run_analysis(hass, data, msg["exact"], notify=True), "keepwise_analysis")
    connection.send_result(msg["id"], {"running": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "keepwise/save",
        vol.Required("settings"): dict,
        vol.Optional("clean_up", default=False): bool,
        vol.Optional("backup", default=False): bool,
        vol.Optional("leftover_ids", default=list): [str],
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_save(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Save everything; with clean_up, apply it right away (backup, leftover data, durations, shrink)."""
    if (data := _data(hass)) is None:
        connection.send_error(msg["id"], "not_loaded", "Keepwise is not loaded")
        return
    try:
        settings = validate_settings(msg["settings"])
    except vol.Invalid as err:
        connection.send_error(msg["id"], "invalid_settings", str(err))
        return
    if _is_custom(settings):
        settings["nightly"] = True  # required, see _is_custom
    leftover_ids: list[str] = []
    if msg["clean_up"]:
        if data.running:
            connection.send_error(msg["id"], "busy", "Keepwise is already working")
            return
        if hass.state is not CoreState.running or recorder_access.migration_in_progress(hass):
            connection.send_error(msg["id"], "not_started", "Home Assistant has not finished starting")
            return
        if msg["backup"] and "backup" not in hass.config.components:
            connection.send_error(msg["id"], "no_backup", "The backup integration is not loaded")
            return
    if msg["leftover_ids"]:
        if failing := failing_integrations(hass):
            # Their entities may be missing right now and look unused.
            connection.send_error(msg["id"], "integrations_failing", ", ".join(failing))
            return
        if data.analysis is None or time.time() - data.analysis["generated_at"] > ANALYSIS_MAX_AGE:
            connection.send_error(msg["id"], "analysis_old", "The calculation is older than 24 hours")
            return
        existing = existing_entity_ids(hass)
        known = {item["entity_id"] for item in data.analysis["unused"]}
        energy = await energy_statistic_ids(hass)  # the energy dashboard's data is always kept
        leftover_ids = sorted(
            {e for e in msg["leftover_ids"] if e in known and e not in existing and e not in energy}
        )
    data.settings = settings
    data.settings_saved = True
    await data.settings_store.async_save(settings)
    await _async_sync_keep_days(hass, data)
    if msg["clean_up"]:
        data.start(
            hass,
            _async_apply_job(
                hass, data, backup=msg["backup"], leftover_ids=leftover_ids, shrink=settings["shrink"]
            ),
            "keepwise_cleanup",
        )
    connection.send_result(
        msg["id"],
        {
            "settings": settings,
            "leftover_ids": leftover_ids,
            "restart_needed": _restart_needed(hass, data),
            "required_keep_days": data.required_keep_days,
        },
    )


# ----- Setup -----


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register what lives as long as Home Assistant runs: commands and files."""
    for command in (ws_overview, ws_progress, ws_analyze, ws_save):
        websocket_api.async_register_command(hass, command)
    version = str((await async_get_integration(hass, DOMAIN)).version)
    # The panel's files live under a path with the version in it, so that a browser
    # never mixes files of an old and a new version (relative imports keep the path).
    await hass.http.async_register_static_paths(
        [
            StaticPathConfig(STATIC_URL, str(_FRONTEND_DIR), cache_headers=False),
            StaticPathConfig(f"{STATIC_URL}/v{version}", str(_FRONTEND_DIR), cache_headers=False),
        ]
    )
    # The Keepwise logo as a sidebar icon ("keepwise:logo").
    frontend.add_extra_js_url(hass, f"{STATIC_URL}/v{version}/icons.js")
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
    if stored_state := await data.state_store.async_load():
        data.last_cleanup = stored_state.get("last_cleanup")
    entry.runtime_data = data

    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL_PATH,
        webcomponent_name=PANEL_ELEMENT,
        module_url=f"{STATIC_URL}/v{version}/keepwise-panel.js",
        sidebar_title="Keepwise",
        sidebar_icon=PANEL_ICON,
        require_admin=True,
        config={},
    )

    # After Home Assistant has started: take over the recorder settings and, on the
    # first start, analyse once so the panel has numbers. Not while Home Assistant
    # starts: the recorder is busy then, and entities that are not loaded yet
    # would look unused.
    @callback
    def _after_start(_hass: HomeAssistant) -> None:
        entry.async_create_background_task(hass, _async_take_over_config(hass, data), "keepwise_config")
        if data.analysis is None and not data.running:
            data.start(hass, _async_run_analysis(hass, data), "keepwise_analysis")

    entry.async_on_unload(async_at_started(hass, _after_start))

    @callback
    def _nightly(_now: Any) -> None:
        if data.settings_saved and data.settings.get("nightly") and not data.running:
            shrink = None if data.settings.get("shrink", True) else False
            data.start(hass, _async_apply_job(hass, data, shrink=shrink, nightly=True), "keepwise_cleanup")

    entry.async_on_unload(
        async_track_time_change(hass, _nightly, hour=NIGHTLY_HOUR, minute=NIGHTLY_MINUTE, second=0)
    )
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
    await Store(hass, STORAGE_VERSION, STATE_KEY).async_remove()
    ir.async_delete_issue(hass, DOMAIN, "restart_required")
    ir.async_delete_issue(hass, DOMAIN, "keep_days_manual")
