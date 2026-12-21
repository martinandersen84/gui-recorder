"""Keepwise: see and tune how much history Home Assistant keeps.

Reads the recorder database to show what takes space, stores durations and
exceptions, applies them every night, and deletes unused data (history of entities
that no longer exist) on request. Raw values are deleted with Home Assistant's own
recorder tools; long-term values, which Home Assistant keeps forever, are cut by a
task inside the recorder. purge_keep_days is managed in keepwise_recorder.yaml.
"""

from __future__ import annotations

import asyncio
from collections import deque
from functools import partial
import logging
import math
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
from homeassistant.util import dt as dt_util

from . import recorder_access, recorder_config
from .analysis import FORMAT_VERSION, STEPS, Analysis, analyze, count_states
from .cleanup import (
    REPACK_MIN_BYTES,
    REPACK_MIN_SHARE,
    async_cleanup,
    async_due,
    durations_key,
    async_repack,
    batch_notes,
    poll_notes,
    wait_while_deleting,
)
from .const import (
    ANALYSIS_MAX_AGE,
    DELETE_STALL,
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
from .usage import dashboard_entity_ids, energy_statistic_ids, existing_entity_ids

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
        # Raw value rows still to delete in the running step (shown in the panel).
        self.rows_left: int | None = None
        # A new purge_keep_days waits for a restart; checked again after the next start.
        self.awaiting_restart = False
        # When the new purge_keep_days was found active after a restart (shown once).
        self.settings_active_at: float | None = None
        self.last_nightly: dict[str, Any] | None = None
        # What the running job did lately, for the live log in the panel.
        self.events: deque[dict[str, Any]] = deque(maxlen=80)
        self.rows_total: int | None = None

    def note(self, text: str) -> None:
        self.events.append({"t": time.time(), "x": text})

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def start(self, hass: HomeAssistant, job, name: str) -> None:
        """Run one background job (analysis or deletion) at a time."""
        self.started_at = time.time()
        self.error = None
        self.step = None
        self.fraction = 0.0
        self.rows_left = None
        self.rows_total = None
        self.events.clear()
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
    await _async_check_restart(hass, data)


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


async def _async_save_state(data: KeepwiseData) -> None:
    await data.state_store.async_save(
        {
            "last_cleanup": data.last_cleanup,
            "awaiting_restart": data.awaiting_restart,
            "settings_active_at": data.settings_active_at,
            "last_nightly": data.last_nightly,
        }
    )


async def _async_check_restart(hass: HomeAssistant, data: KeepwiseData) -> None:
    """Remember a pending restart; after it, say once that the new value is active."""
    needed = _restart_needed(hass, data)
    if needed and not data.awaiting_restart:
        data.awaiting_restart = True
        await _async_save_state(data)
    elif not needed and data.awaiting_restart and data.required_keep_days is not None:
        data.awaiting_restart = False
        data.settings_active_at = time.time()
        await _async_save_state(data)
        persistent_notification.async_create(
            hass,
            "Home Assistant has restarted and uses your new settings. "
            "Keepwise trims your history to your durations each night.",
            title="Keepwise: settings are active",
            notification_id="keepwise_restart",
        )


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
        if data.settings_saved:
            # What the saved durations still have to delete (after an interrupted cleanup).
            data.step = "forecast"
            result["due"] = await async_due(hass, data.settings, result)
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


async def _async_delete_entities(hass: HomeAssistant, data: KeepwiseData, entity_ids: list[str], fast: bool) -> int:
    """Delete all history of entities that no longer exist, completely. Returns raw rows left.

    fast: in large rounds inside the recorder; otherwise with recorder.purge_entities,
    which deletes in small rounds. Long-term values go with the recorder's clear_statistics.
    """
    db_path = recorder_access.sqlite_path(hass)
    if db_path is None:
        raise RuntimeError("not_sqlite")
    instance = recorder_access.recorder(hass)
    total = await hass.async_add_executor_job(count_states, db_path, entity_ids)
    data.rows_left = data.rows_total = total
    _LOGGER.info("Keepwise deletes orphaned data of %d entities (%d rows)", len(entity_ids), total)
    data.note(f"Orphaned data: {len(entity_ids):,} entities, {total:,} entries")

    def _left(left: int) -> None:
        data.rows_left = left
        data.fraction = 0.95 * (1 - left / total) if total else 0.95

    left = total
    if fast and recorder_access.fast_delete_available():
        data.note("Fast delete: going through the database file in order")
        gone = 0

        def _round(result: dict, _share: float) -> None:
            nonlocal gone
            gone += result["deleted"]
            _left(max(0, total - gone))
            if result["deleted"]:
                batch_notes(data.note, result["per_entity"], max(0, total - gone))

        await recorder_access.sweep_all(hass, dict.fromkeys(entity_ids, math.inf), _round)
        left = 0
    else:
        await hass.services.async_call(
            "recorder", "purge_entities", {"entity_id": entity_ids, "keep_days": 0}, blocking=True
        )
        await instance.async_block_till_done()
        data.note("Home Assistant deletes them now, in its own small rounds")

        async def _count() -> int:
            return await hass.async_add_executor_job(count_states, db_path, entity_ids)

        first = await _count()
        tell = poll_notes(data.note, first)

        def _on(left: int) -> None:
            _left(left)
            tell(left)

        left = await wait_while_deleting(_count, first, _on)
        if left:
            data.note(f"No progress for {DELETE_STALL // 60} minutes: {left:,} entries stay for now")
    data.note("Deleting their long-term values")
    instance.async_clear_statistics(entity_ids)
    await instance.async_block_till_done()
    data.fraction = 1.0
    data.rows_left = None
    return left


def _is_custom(settings: dict) -> bool:
    """Anything different from Home Assistant's defaults needs Keepwise's nightly cleanup."""
    return settings["raw_days"] != 10 or settings["long_term_days"] != 0 or bool(settings.get("exceptions"))


LOCAL_AGENTS = ("hassio.local", "backup.local")
BACKUP_NAME = "Keepwise: before cleanup"


def _agent_kind(agent_id: str) -> str:
    """local: this disk. disk: a network storage or extra disk added in Home Assistant
    (written there directly). remote: cloud and integrations (written here first)."""
    if agent_id in LOCAL_AGENTS:
        return "local"
    if agent_id.startswith("hassio."):
        return "disk"
    return "remote"


async def _async_backup_info(hass: HomeAssistant) -> dict:
    """Backup locations and the backups on this disk, for the bar at the bottom."""
    if "backup" not in hass.config.components:
        return {"available": False, "agents": [], "local": [], "local_agent": None, "last_ts": None}
    from homeassistant.components.backup import async_get_manager  # noqa: PLC0415

    manager = async_get_manager(hass)
    agents = [
        {"id": agent_id, "name": agent.name, "kind": _agent_kind(agent_id)}
        for agent_id, agent in manager.backup_agents.items()
    ]
    local_agent = next((a["id"] for a in agents if a["kind"] == "local"), None)
    backups, _errors = await manager.async_get_backups()
    local: list[dict] = []
    last_ts: float | None = None
    for backup in backups.values():
        try:
            ts = dt_util.parse_datetime(backup.date)
            stamp = ts.timestamp() if ts else None
        except (TypeError, ValueError):
            stamp = None
        if backup.database_included and stamp and (last_ts is None or stamp > last_ts):
            last_ts = stamp
        if local_agent and local_agent in backup.agents:
            local.append(
                {
                    "id": backup.backup_id,
                    "name": backup.name,
                    "ts": stamp,
                    "bytes": backup.agents[local_agent].size,
                    "elsewhere": sorted(
                        manager.backup_agents[a].name
                        for a in backup.agents
                        if a != local_agent and a in manager.backup_agents
                    ),
                    "keepwise": backup.name == BACKUP_NAME,
                }
            )
    local.sort(key=lambda b: b["ts"] or 0, reverse=True)
    return {"available": True, "agents": agents, "local": local, "local_agent": local_agent, "last_ts": last_ts}


async def _async_backup_with_database(hass: HomeAssistant, agent_id: str) -> None:
    """Back up Home Assistant with its database before a cleanup.

    Only Home Assistant itself (settings and database), no apps or folders: that is
    what gets changed, and it keeps the size predictable. Uses the password of the
    automatic backup settings.
    """
    from homeassistant.components.backup import async_get_manager  # noqa: PLC0415

    manager = async_get_manager(hass)
    await manager.async_create_backup(
        agent_ids=[agent_id],
        include_addons=None,
        include_all_addons=False,
        include_database=True,
        include_folders=None,
        include_homeassistant=True,
        name=BACKUP_NAME,
        password=manager.config.data.create_backup.password,
    )


async def _async_delete_old_backups(hass: HomeAssistant, backup_ids: list[str], agent_id: str) -> None:
    """Delete backups from this disk only; copies in other locations stay."""
    from homeassistant.components.backup import async_get_manager  # noqa: PLC0415

    manager = async_get_manager(hass)
    for backup_id in backup_ids:
        errors = await manager.async_delete_backup(backup_id, agent_ids=[agent_id])
        if errors:
            raise RuntimeError(f"delete_backup_failed:{next(iter(errors.values()))}")


async def _async_apply_job(
    hass: HomeAssistant,
    data: KeepwiseData,
    *,
    backup_to: str | None = None,
    delete_backups: list[str] | None = None,
    local_agent: str | None = None,
    leftover_ids: list[str] | None = None,
    durations: bool = True,
    shrink: bool | None = None,
    nightly: bool = False,
    settings_log: dict | None = None,
    fast: bool = False,
) -> None:
    """Delete old backups, back up, delete leftover data, apply durations, shrink, calculate again.

    shrink None means: only if the cleanup freed a lot. If a step fails, everything
    after it is skipped; if the backup fails, nothing is deleted.
    """
    leftover_ids = leftover_ids or []
    delete_backups = delete_backups or []
    data.steps = (
        (["old_backups"] if delete_backups and local_agent else [])
        + (["backup"] if backup_to else [])
        + (["delete"] if leftover_ids else [])
        + (["cleanup"] if durations else [])
        + (["shrink"] if shrink is not False else [])
        + list(STEPS)
    )
    analysis = data.analysis or {}
    file_before = analysis.get("file_bytes", 0)
    freed = 0
    summary: dict[str, Any] = {"nightly": nightly}
    # What was done, step by step, for the log in the panel.
    log: list[dict[str, Any]] = [{"step": "settings", "ok": True, **settings_log}] if settings_log else []
    incomplete = False
    try:
        await _async_wait_for_recorder(hass)
        if delete_backups and local_agent:
            data.step = "old_backups"
            data.note(f"Deleting {len(delete_backups)} old backups")
            await _async_delete_old_backups(hass, delete_backups, local_agent)
            log.append({"step": "old_backups", "ok": True, "count": len(delete_backups)})
        if backup_to:
            data.step = "backup"
            data.note("Backing up Home Assistant with its database")
            try:
                await _async_backup_with_database(hass, backup_to)
            except Exception as err:
                raise RuntimeError(f"backup_failed:{err}") from err
            log.append({"step": "backup", "ok": True, "agent": backup_to})
            data.note("Backup done")
        if leftover_ids:
            data.step, data.fraction = "delete", 0.0
            by_id = {u["entity_id"]: u for u in analysis.get("unused", [])}
            left = await _async_delete_entities(hass, data, leftover_ids, fast)
            freed += sum(by_id.get(e, {}).get("bytes", 0) for e in leftover_ids)
            summary["leftover_entities"] = len(leftover_ids)
            incomplete = incomplete or bool(left)
            log.append({"step": "delete", "ok": True, "entities": len(leftover_ids), "rows_left": left})
        if durations:
            data.step, data.fraction = "cleanup", 0.0

            def _progress(fraction: float) -> None:
                data.fraction = fraction

            def _rows(left: int) -> None:
                data.rows_left = left

            def _total(total: int) -> None:
                data.rows_total = total

            result = await async_cleanup(
                hass, data.settings, data.analysis, _progress, fast=fast, rows_left=_rows, note=data.note, rows_total=_total
            )
            data.rows_left = None
            incomplete = incomplete or bool(result["raw_rows_left"])
            freed += result["freed_bytes"]
            summary.update({k: v for k, v in result.items() if k != "freed_bytes"})
            log.append({"step": "cleanup", "ok": True, **{k: v for k, v in result.items() if k not in ("freed_bytes", "finished_at")}})
            if result["raw_rows_left"]:
                _LOGGER.warning("Keepwise: %d raw entries are still being deleted by the recorder", result["raw_rows_left"])
        used = analysis.get("used_bytes", 0)
        asked = shrink is True
        if shrink is None:
            shrink = freed >= REPACK_MIN_BYTES or (used and freed >= REPACK_MIN_SHARE * used)
        summary["shrunk"] = False
        if shrink and incomplete:
            # Shrinking now would copy data that is about to go: skip it, it is not an error.
            log.append({"step": "shrink", "ok": False, "skipped": "not_done"})
        elif shrink and (asked or freed > 0 or analysis.get("free_in_file_bytes", 0) > 0):
            data.step, data.fraction = "shrink", 0.0
            expected = max(0, used - freed)
            if await async_repack(hass, expected):
                await recorder_access.recorder(hass).async_block_till_done()
                summary["shrunk"] = True
                log.append({"step": "shrink", "ok": True})
            elif asked:
                raise RuntimeError("shrink_no_room")
            else:
                log.append({"step": "shrink", "ok": False, "skipped": "no_room"})
    except Exception as err:  # noqa: BLE001 - shown in the panel
        _LOGGER.exception("Keepwise cleanup failed")
        data.rows_left = None
        log.append({"step": data.step, "ok": False, "error": str(err)})
        data.last_cleanup = {
            "started_at": data.started_at, "finished_at": time.time(), "error": str(err),
            "step": data.step, "nightly": nightly, "log": log,
        }
        if nightly:
            data.last_nightly = data.last_cleanup
        await _async_save_state(data)
        _notify_cleanup(hass, data.last_cleanup)
        return
    await _async_run_analysis(hass, data)
    if summary["shrunk"] and data.analysis:
        freed = max(freed, file_before - data.analysis["file_bytes"])
    summary.update({"started_at": data.started_at, "finished_at": time.time(), "freed_bytes": int(freed), "log": log})
    data.last_cleanup = summary
    if nightly:
        data.last_nightly = summary
    await _async_save_state(data)
    _LOGGER.info("Keepwise cleanup: %s", {k: v for k, v in summary.items() if k != "log"})
    if not nightly:
        _notify_cleanup(hass, summary)


_ERROR_TEXTS = {
    "shrink_no_room": "There was not enough free space to shrink the database.",
    "backup_failed": "The backup failed, so nothing was deleted.",
    "delete_backup_failed": "An old backup could not be deleted.",
}
_STEP_NAMES = {
    "old_backups": "Delete old backups",
    "backup": "Back up",
    "delete": "Delete orphaned data",
    "cleanup": "Delete older history",
    "shrink": "Shrink database",
}


def _notify_cleanup(hass: HomeAssistant, last: dict) -> None:
    """Tell how a cleanup went: always after one started in the panel, at night only if it failed."""
    if error := last.get("error"):
        reason = _ERROR_TEXTS.get(error.split(":")[0], error)
        step = _STEP_NAMES.get(last.get("step") or "", "")
        message = f"{step + ': ' if step else ''}{reason} Steps after this one were skipped."
        title = "Keepwise: cleanup failed"
    else:
        freed = last.get("freed_bytes", 0)
        message = f"About {freed / 1e9:.1f} GB freed." if freed >= 1e8 else "Your settings are applied."
        if any(step.get("skipped") == "not_done" for step in last.get("log", [])):
            message += " Not everything could be deleted yet, so the database was not shrunk. The nightly cleanup continues."
        title = "Keepwise: cleanup finished"
    persistent_notification.async_create(
        hass,
        f"{message}\n\nOpen [Keepwise](/keepwise) and choose Show log to see every step.",
        title=title,
        notification_id="keepwise_cleanup",
    )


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


def _due(data: KeepwiseData) -> dict | None:
    """Rows the saved durations still have to delete, if the last scan counted them for these settings."""
    due = (data.analysis or {}).get("due")
    if not due or not data.settings_saved or due.get("for") != durations_key(data.settings):
        return None
    return {"raw_rows": due["raw_rows"], "long_term_rows": due["long_term_rows"]}


def _progress(data: KeepwiseData) -> dict:
    return {
        "running": data.running,
        "running_since": data.started_at if data.running else None,
        "step": data.step if data.running else None,
        "fraction": data.fraction if data.running else None,
        "rows_left": data.rows_left if data.running else None,
        "rows_total": data.rows_total if data.running else None,
        "events": list(data.events)[-50:] if data.running else [],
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
            # Still to delete for the saved durations, if the last scan counted it for them.
            "due": _due(data),
            "disk": disk,
            "settings": _current_settings(hass, data),
            "settings_saved": data.settings_saved,
            "recorder": recorder_settings,
            "db_file_bytes": db_file,
            "config": {"state": data.config_state, "reason": data.config_reason, "file": recorder_config.MANAGED_FILE},
            "required_keep_days": data.required_keep_days,
            "restart_needed": _restart_needed(hass, data),
            "last_cleanup": data.last_cleanup,
            "settings_active_at": data.settings_active_at,
            "last_nightly": data.last_nightly,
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


@websocket_api.websocket_command({vol.Required("type"): "keepwise/backups"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_backups(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Backup locations and the backups on this disk."""
    try:
        info = await _async_backup_info(hass)
    except Exception as err:  # noqa: BLE001 - the panel works without it
        _LOGGER.warning("Keepwise could not list backups: %s", err)
        info = {"available": False, "agents": [], "local": [], "local_agent": None, "last_ts": None}
    connection.send_result(msg["id"], info)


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
        vol.Optional("backup_to"): vol.Any(str, None),
        vol.Optional("delete_backups", default=list): [str],
        vol.Optional("shrink"): bool,
        # Delete in large rounds inside the recorder instead of Home Assistant's purge.
        vol.Optional("fast_delete", default=False): bool,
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
        wants_backup = msg["backup"] or bool(msg.get("backup_to")) or bool(msg["delete_backups"])
        if wants_backup and "backup" not in hass.config.components:
            connection.send_error(msg["id"], "no_backup", "The backup integration is not loaded")
            return
        info = await _async_backup_info(hass) if wants_backup else {"agents": [], "local": [], "local_agent": None}
        backup_to = msg.get("backup_to") or (info["local_agent"] if msg["backup"] else None)
        if backup_to and backup_to not in {a["id"] for a in info["agents"]}:
            connection.send_error(msg["id"], "no_backup_location", "This backup location is not available")
            return
        local_ids = {b["id"] for b in info["local"]}
        delete_backups = [b for b in msg["delete_backups"] if b in local_ids]
    if msg["leftover_ids"]:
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
    await _async_check_restart(hass, data)
    if msg["clean_up"]:
        data.start(
            hass,
            _async_apply_job(
                hass,
                data,
                backup_to=backup_to,
                delete_backups=delete_backups,
                local_agent=info["local_agent"],
                leftover_ids=leftover_ids,
                shrink=msg.get("shrink", False),
                settings_log={
                    "keep_days": data.required_keep_days,
                    "managed": data.config_state == "managed",
                    "restart": _restart_needed(hass, data),
                },
                fast=msg["fast_delete"],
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
    for command in (ws_overview, ws_progress, ws_backups, ws_analyze, ws_save):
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
        data.awaiting_restart = bool(stored_state.get("awaiting_restart"))
        data.settings_active_at = stored_state.get("settings_active_at")
        data.last_nightly = stored_state.get("last_nightly")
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
            # At night Keepwise only deletes; the file is shrunk only when chosen with Apply.
            data.start(hass, _async_apply_job(hass, data, shrink=False, nightly=True), "keepwise_cleanup")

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
    """Delete the stored analysis and settings when Keepwise is removed, and give the
    recorder section back to configuration.yaml, so Home Assistant cleans up by itself."""
    try:
        if await hass.async_add_executor_job(recorder_config.release, hass.config.config_dir):
            persistent_notification.async_create(
                hass,
                "Keepwise was removed. The recorder settings are back in configuration.yaml. "
                "Restart Home Assistant so it cleans up by itself again.",
                title="Keepwise removed",
                notification_id="keepwise_removed",
            )
    except Exception:  # noqa: BLE001 - removing must not fail
        _LOGGER.exception("Keepwise could not give back the recorder settings")
    await Store(hass, STORAGE_VERSION, STORAGE_KEY).async_remove()
    await Store(hass, SETTINGS_VERSION, SETTINGS_KEY).async_remove()
    await Store(hass, STORAGE_VERSION, STATE_KEY).async_remove()
    ir.async_delete_issue(hass, DOMAIN, "restart_required")
    ir.async_delete_issue(hass, DOMAIN, "keep_days_manual")
