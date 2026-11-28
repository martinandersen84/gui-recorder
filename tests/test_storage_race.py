"""Stored data must never be overwritten with a stale snapshot.

Long operations (database analysis, purge with repack) keep a reference to the
stored data across slow awaits and save it when they finish. Whatever the user
changed in the meantime has to survive that save.
"""
from __future__ import annotations

import asyncio
import copy
from pathlib import Path
import threading
from unittest.mock import patch

import pytest
import yaml

from homeassistant.core import HomeAssistant, ServiceCall
from homeassistant.helpers.storage import Store

from custom_components.gui_recorder import db_stats
from custom_components.gui_recorder.const import DEFAULT_STORAGE, DOMAIN
from custom_components.gui_recorder.storage import (
    async_load_data,
    async_reload_data,
    async_save_data,
    get_store,
)
from custom_components.gui_recorder.yaml_writer import async_write_yaml

from .conftest import create_states_db, read_generated_yaml


async def _read_store(hass: HomeAssistant) -> dict:
    """Read what is persisted, bypassing everything held in memory."""
    stored = await get_store(hass).async_load()
    assert stored is not None
    return stored


async def _simulate_restart(hass: HomeAssistant) -> dict:
    """Drop the in-memory state and start again from the store, as a restart does."""
    hass.data[DOMAIN].pop("data", None)
    hass.data[DOMAIN].pop("store", None)
    data = await async_load_data(hass)
    await async_write_yaml(hass)
    return data


async def test_toggle_during_db_analysis_is_not_lost(hass: HomeAssistant, ws, config_dir: Path) -> None:
    create_states_db(config_dir / "home-assistant_v2.db", {"sensor.noisy": 3})
    hass.states.async_set("sensor.noisy", "1")

    started = threading.Event()
    release = threading.Event()
    real_analyze = db_stats._analyze_sqlite_db

    def slow_analyze(db_path: str) -> dict:
        started.set()
        assert release.wait(10)
        return real_analyze(db_path)

    # A plain function, not a Mock: the test harness runs Mock executor jobs inline.
    with patch.object(db_stats, "_analyze_sqlite_db", new=slow_analyze):
        analysis = hass.async_create_task(db_stats.async_analyze_db(hass))
        try:
            async with asyncio.timeout(10):
                while not started.is_set():
                    await asyncio.sleep(0.01)
            # The COUNT is running in the executor; the user toggles an entity now.
            result = await ws.call("set_entity", entity_id="sensor.noisy", recorded=False)
            assert result["changed"] is True
        finally:
            release.set()
        stats = await analysis

    assert stats["error"] is None
    assert stats["entity_counts"] == {"sensor.noisy": 3}

    data = hass.data[DOMAIN]["data"]
    assert data["excluded_entities"] == ["sensor.noisy"]
    assert data["pending_restart"] is True
    assert data["stats"]["entity_counts"] == {"sensor.noisy": 3}

    stored = await _read_store(hass)
    assert stored["excluded_entities"] == ["sensor.noisy"]
    assert stored["stats"]["entity_counts"] == {"sensor.noisy": 3}

    # The YAML is regenerated from storage on startup: the exclusion must still be there.
    restarted = await _simulate_restart(hass)
    assert restarted["excluded_entities"] == ["sensor.noisy"]
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {"entities": ["sensor.noisy"]}


@pytest.mark.parametrize("command", ["purge_all", "purge_excluded_entities"])
async def test_toggle_during_purge_with_repack_is_not_lost(
    hass: HomeAssistant, ws, hass_ws_client, config_dir: Path, command: str
) -> None:
    from pytest_homeassistant_custom_component.common import async_mock_service

    hass.states.async_set("sensor.noisy", "1")
    async_mock_service(hass, "recorder", "purge_entities")

    entered = asyncio.Event()
    release = asyncio.Event()
    purge_calls: list[ServiceCall] = []

    async def slow_purge(call: ServiceCall) -> None:
        purge_calls.append(call)
        entered.set()
        await release.wait()

    hass.services.async_register("recorder", "purge", slow_purge)

    await ws.call("set_repack_after_manual_purge", repack_after_manual_purge=True)
    # purge_excluded_entities only repacks when there is something to purge.
    await ws.call("set_entities_bulk", entity_ids=["sensor.old"], recorded=False)

    purger = await hass_ws_client(hass)
    await purger.send_json({"id": 1, "type": f"gui_recorder/{command}"})
    try:
        async with asyncio.timeout(10):
            await entered.wait()
        assert hass.data[DOMAIN]["data"]["repack_in_progress"] is True
        assert (await _read_store(hass))["repack_in_progress"] is True

        # The repack is running; the user toggles an entity now.
        result = await ws.call("set_entity", entity_id="sensor.noisy", recorded=False)
        assert result["changed"] is True
    finally:
        release.set()

    response = await purger.receive_json()
    assert response["success"], response
    assert response["result"]["repacked"] is True
    assert len(purge_calls) == 1
    assert purge_calls[0].data["repack"] is True

    data = hass.data[DOMAIN]["data"]
    assert data["excluded_entities"] == ["sensor.noisy", "sensor.old"]
    assert data["repack_in_progress"] is False

    stored = await _read_store(hass)
    assert stored["excluded_entities"] == ["sensor.noisy", "sensor.old"]
    assert stored["repack_in_progress"] is False
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {
        "entities": ["sensor.noisy", "sensor.old"]
    }


async def test_data_survives_save_and_load_round_trip(hass: HomeAssistant, gui_recorder, config_dir: Path) -> None:
    data = hass.data[DOMAIN]["data"]
    data["excluded_entities"] = ["sensor.b", " sensor.a ", "sensor.b", ""]
    data["rescued_entities"] = ["sensor.c"]
    data["manual_exclusions_yaml"] = "exclude:\n  entity_globs:\n    - '*_power'\n"
    data["purge_keep_days"] = 30
    data["auto_update_data"] = False
    data["stats"] = {
        "entity_counts": {"sensor.a": 7},
        "generated_at": "2026-01-01T00:00:00+00:00",
        "db_path": "home-assistant_v2.db",
        "db_size_bytes": 4096,
        "total_rows": 7,
        "error": None,
    }
    await async_save_data(hass, data)

    expected = copy.deepcopy(DEFAULT_STORAGE)
    expected.update(
        excluded_entities=["sensor.a", "sensor.b"],
        rescued_entities=["sensor.c"],
        manual_exclusions_yaml=data["manual_exclusions_yaml"],
        purge_keep_days=30,
        auto_update_data=False,
        stats=copy.deepcopy(data["stats"]),
    )
    assert data == expected
    assert await _read_store(hass) == expected

    restarted = await _simulate_restart(hass)
    assert restarted is not data
    assert restarted == expected
    assert hass.data[DOMAIN]["data"] is restarted


async def test_load_fills_in_defaults_for_keys_missing_from_the_store(
    hass: HomeAssistant, gui_recorder, config_dir: Path
) -> None:
    # A store written by an older version: fewer keys, unsorted list with duplicates.
    await get_store(hass).async_save({"excluded_entities": ["sensor.b", "sensor.a", "sensor.b"], "purge_keep_days": 3})

    data = await _simulate_restart(hass)
    expected = copy.deepcopy(DEFAULT_STORAGE)
    expected.update(excluded_entities=["sensor.a", "sensor.b"], purge_keep_days=3)
    assert data == expected


async def test_saving_and_reloading_keep_the_same_dict(hass: HomeAssistant, gui_recorder, config_dir: Path) -> None:
    data = hass.data[DOMAIN]["data"]

    data["excluded_entities"] = ["sensor.b", "sensor.a"]
    await async_save_data(hass, data)
    assert hass.data[DOMAIN]["data"] is data
    assert data["excluded_entities"] == ["sensor.a", "sensor.b"]

    assert await async_reload_data(hass) is data
    assert await async_load_data(hass) is data
    assert hass.data[DOMAIN]["data"] is data


async def test_saving_another_dict_replaces_the_content_in_place(
    hass: HomeAssistant, gui_recorder, config_dir: Path
) -> None:
    data = hass.data[DOMAIN]["data"]
    data["purge_keep_days"] = 99
    await async_save_data(hass, data)

    await async_save_data(hass, {"excluded_entities": ["sensor.b", "sensor.a"], "commit_interval": 1})

    expected = copy.deepcopy(DEFAULT_STORAGE)
    expected.update(excluded_entities=["sensor.a", "sensor.b"], commit_interval=1)
    assert hass.data[DOMAIN]["data"] is data
    assert data == expected
    assert await _read_store(hass) == expected


async def test_store_is_given_a_snapshot_not_the_live_dict(hass: HomeAssistant, gui_recorder, config_dir: Path) -> None:
    data = hass.data[DOMAIN]["data"]
    data["excluded_entities"] = ["sensor.a"]
    data["stats"]["entity_counts"] = {"sensor.a": 1}

    saved: list[dict] = []

    async def capture(self: Store, payload: dict) -> None:
        saved.append(payload)

    with patch.object(Store, "async_save", capture):
        await async_save_data(hass, data)

    assert len(saved) == 1
    snapshot = saved[0]
    assert snapshot == data
    assert snapshot is not data
    assert snapshot["excluded_entities"] is not data["excluded_entities"]
    assert snapshot["stats"] is not data["stats"]

    # Changes made while the store is still serialising must not leak into the snapshot.
    data["excluded_entities"].append("sensor.b")
    data["stats"]["entity_counts"]["sensor.b"] = 2
    assert snapshot["excluded_entities"] == ["sensor.a"]
    assert snapshot["stats"]["entity_counts"] == {"sensor.a": 1}


async def test_defaults_are_not_shared_with_the_module_constant(
    hass: HomeAssistant, gui_recorder, config_dir: Path
) -> None:
    pristine = copy.deepcopy(DEFAULT_STORAGE)
    data = hass.data[DOMAIN]["data"]

    assert data["stats"] is not DEFAULT_STORAGE["stats"]
    assert data["excluded_entities"] is not DEFAULT_STORAGE["excluded_entities"]

    data["stats"]["entity_counts"]["sensor.a"] = 5
    data["stats"]["error"] = "boom"
    await async_save_data(hass, data)
    assert hass.data[DOMAIN]["data"]["stats"] is not DEFAULT_STORAGE["stats"]
    assert DEFAULT_STORAGE == pristine


async def test_initialize_again_keeps_the_live_dict(hass: HomeAssistant, config_dir: Path) -> None:
    """Reloading the config entry must not swap the dict under a running operation."""
    from custom_components import gui_recorder as integration

    with patch.object(integration, "async_setup_panel"):
        await integration._async_initialize(hass)
        data = hass.data[DOMAIN]["data"]
        data["excluded_entities"] = ["sensor.a"]
        data["pending_restart"] = True
        data["repack_in_progress"] = True
        await async_save_data(hass, data)

        await integration._async_initialize(hass)

    assert hass.data[DOMAIN]["data"] is data
    assert data["excluded_entities"] == ["sensor.a"]
    assert data["pending_restart"] is False
    assert data["repack_in_progress"] is False

    stored = await _read_store(hass)
    assert stored["excluded_entities"] == ["sensor.a"]
    assert stored["pending_restart"] is False
    assert stored["repack_in_progress"] is False
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {"entities": ["sensor.a"]}
