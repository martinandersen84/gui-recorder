"""Set up Keepwise in a real (test) Home Assistant and call the panel's websocket API."""

from pathlib import Path
from unittest.mock import patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.components.recorder.common import async_wait_recording_done

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_registry as er

pytest.importorskip("hass_frontend")


@pytest.fixture
def recorder_db_url(tmp_path):
    # Keepwise reads the SQLite file itself, so the test needs a real file.
    return f"sqlite:///{tmp_path}/home-assistant_v2.db"


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(hass, enable_custom_integrations):
    # The test harness brings its own custom_components package; add ours to it.
    import custom_components

    ours = str(Path(__file__).resolve().parent.parent / "custom_components")
    if ours not in custom_components.__path__:
        custom_components.__path__.append(ours)
    yield


@pytest.fixture(autouse=True)
def own_config_dir(hass, tmp_path):
    # Keepwise reads and writes files in the config folder; use a fresh one per test.
    hass.config.config_dir = str(tmp_path / "config")
    (tmp_path / "config").mkdir()
    yield


async def test_setup_and_overview(recorder_mock, hass: HomeAssistant, hass_ws_client, hass_storage) -> None:
    hass.states.async_set("sensor.outdoor", "5")
    hass.states.async_set("sensor.outdoor", "6")
    await async_wait_recording_done(hass)

    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    await entry.runtime_data.task  # first analysis runs on setup

    assert "keepwise" in hass.data["frontend_panels"]

    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": "keepwise/overview"})
    msg = await client.receive_json()
    assert msg["success"], msg
    result = msg["result"]
    assert result["error"] is None
    assert result["recorder"]["sqlite"] is True
    assert result["analysis"]["state_rows"] >= 2
    assert result["disk"]["total_bytes"] > 0
    assert result["steps"] == ["sizes", "entities", "statistics", "forecast"]
    assert result["running"] is False and result["step"] is None
    # Before the first save, Keepwise shows what Home Assistant does today.
    assert result["settings_saved"] is False
    assert result["settings"]["raw_days"] == hass.data["recorder_instance"].keep_days

    new = {"raw_days": 30, "long_term_days": 1095, "nightly": True,
           "exceptions": [{"kind": "entity", "id": "sensor.outdoor", "raw_days": 365}]}
    await client.send_json({"id": 3, "type": "keepwise/save", "settings": new})
    msg = await client.receive_json()
    assert msg["success"], msg
    await client.send_json({"id": 4, "type": "keepwise/save", "settings": {"raw_days": 0}})
    msg = await client.receive_json()
    assert not msg["success"] and msg["error"]["code"] == "invalid_settings"
    await client.send_json({"id": 5, "type": "keepwise/overview"})
    msg = await client.receive_json()
    assert msg["result"]["settings_saved"] is True
    assert msg["result"]["settings"]["exceptions"][0]["raw_days"] == 365

    await client.send_json({"id": 6, "type": "keepwise/analyze"})
    msg = await client.receive_json()
    assert msg["success"]
    await entry.runtime_data.task

    assert await hass.config_entries.async_unload(entry.entry_id)
    assert "keepwise" not in hass.data.get("frontend_panels", {})

    # Removing Keepwise deletes its stored analysis and settings.
    assert "keepwise.analysis" in hass_storage and "keepwise.settings" in hass_storage
    assert await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert "keepwise.analysis" not in hass_storage
    assert "keepwise.settings" not in hass_storage


async def test_fast_delete_unused(recorder_mock, hass: HomeAssistant, hass_ws_client) -> None:
    """Fast delete removes all rows of orphaned entities inside the recorder, keeps the rest."""
    for value in ("1", "2", "3"):
        hass.states.async_set("sensor.gone", value, {"unit_of_measurement": "W"})
    hass.states.async_set("sensor.kept", "3")
    await async_wait_recording_done(hass)
    hass.states.async_remove("sensor.gone")
    await async_wait_recording_done(hass)

    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    data = entry.runtime_data
    await data.task

    client = await hass_ws_client(hass)
    keep = {"raw_days": 10, "long_term_days": 0}
    await client.send_json({"id": 2, "type": "keepwise/save", "settings": keep, "clean_up": True,
                            "leftover_ids": ["sensor.gone"], "fast_delete": True})
    msg = await client.receive_json()
    assert msg["success"], msg
    await data.task
    await async_wait_recording_done(hass)

    def _rows() -> dict:
        import sqlite3

        con = sqlite3.connect(hass.data["recorder_instance"].db_url.removeprefix("sqlite:///"))
        rows = dict(con.execute(
            "SELECT m.entity_id, count(s.state_id) FROM states_meta m LEFT JOIN states s ON s.metadata_id = m.metadata_id "
            "GROUP BY m.entity_id"
        ).fetchall())
        con.close()
        return rows

    rows = await hass.async_add_executor_job(_rows)
    assert "sensor.gone" not in rows  # its rows and its states_meta entry are gone
    assert rows.get("sensor.kept", 0) >= 1
    log = data.last_cleanup["log"]
    assert log[1]["step"] == "delete" and log[1]["rows_left"] == 0 and log[1]["ok"]
    # The live log named the entity and what it deleted.
    assert any(e["x"].startswith("sensor.gone: ") for e in data.events)


async def test_fast_delete_history(recorder_mock, hass: HomeAssistant, hass_ws_client) -> None:
    """Fast delete goes through the file in order and removes only rows older than the duration."""
    for value in ("1", "2", "3"):
        hass.states.async_set("sensor.old", value)
        hass.states.async_set("sensor.new", value)
    await async_wait_recording_done(hass)
    db = hass.data["recorder_instance"].db_url.removeprefix("sqlite:///")

    def _backdate() -> None:
        import sqlite3

        con = sqlite3.connect(db)
        con.execute(
            "UPDATE states SET last_updated_ts = last_updated_ts - 40 * 86400 WHERE metadata_id = "
            "(SELECT metadata_id FROM states_meta WHERE entity_id = 'sensor.old') AND state != '3'"
        )
        con.commit()
        con.close()

    await hass.async_add_executor_job(_backdate)

    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    data = entry.runtime_data
    await data.task

    client = await hass_ws_client(hass)
    await client.send_json({"id": 2, "type": "keepwise/save", "settings": {"raw_days": 5, "long_term_days": 0},
                            "clean_up": True, "fast_delete": True})
    msg = await client.receive_json()
    assert msg["success"], msg
    await data.task
    await async_wait_recording_done(hass)

    def _states() -> dict:
        import sqlite3

        con = sqlite3.connect(db)
        rows = {}
        for entity_id, state in con.execute(
            "SELECT m.entity_id, s.state FROM states s JOIN states_meta m ON s.metadata_id = m.metadata_id"
        ):
            rows.setdefault(entity_id, []).append(state)
        con.close()
        return rows

    rows = await hass.async_add_executor_job(_states)
    assert rows["sensor.old"] == ["3"]  # the two backdated values are gone
    assert sorted(rows["sensor.new"]) == ["1", "2", "3"]
    cleanup = next(e for e in data.last_cleanup["log"] if e["step"] == "cleanup")
    assert cleanup["raw_rows"] == 2 and cleanup["raw_rows_left"] == 0 and cleanup["fast"]


async def test_delete_unused(recorder_mock, hass: HomeAssistant, hass_ws_client) -> None:
    hass.states.async_set("sensor.gone", "1")
    hass.states.async_set("sensor.gone", "2")
    hass.states.async_set("sensor.kept", "3")
    await async_wait_recording_done(hass)
    hass.states.async_remove("sensor.gone")
    await async_wait_recording_done(hass)

    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    data = entry.runtime_data
    await data.task
    assert "sensor.gone" in [u["entity_id"] for u in data.analysis["unused"]]

    client = await hass_ws_client(hass)
    keep = {"raw_days": 10, "long_term_days": 0}
    # Entities that still exist are never deleted.
    await client.send_json({"id": 2, "type": "keepwise/save", "settings": keep, "clean_up": True,
                            "leftover_ids": ["sensor.gone", "sensor.kept"]})
    msg = await client.receive_json()
    assert msg["success"], msg
    assert msg["result"]["leftover_ids"] == ["sensor.gone"]
    await data.task
    assert data.error is None
    assert data.last_cleanup["leftover_entities"] == 1
    log = data.last_cleanup["log"]
    assert [e["step"] for e in log] == ["settings", "delete", "cleanup"]
    assert all(e["ok"] for e in log) and log[1]["entities"] == 1 and log[1]["rows_left"] == 0
    assert "sensor.gone" not in [u["entity_id"] for u in data.analysis["unused"]]
    assert data.analysis["entities"].get("sensor.kept")

    assert await hass.config_entries.async_unload(entry.entry_id)


async def test_delete_safety_checks(recorder_mock, hass: HomeAssistant, hass_ws_client) -> None:
    """Old calculations, failing integrations and energy statistics block deleting."""
    hass.states.async_set("sensor.old_meter", "1")
    hass.states.async_set("sensor.gone", "1")
    await async_wait_recording_done(hass)
    hass.states.async_remove("sensor.old_meter")
    hass.states.async_remove("sensor.gone")
    await async_wait_recording_done(hass)
    # sensor.gone is still named on a dashboard.
    storage = Path(hass.config.path(".storage"))
    storage.mkdir(exist_ok=True)
    (storage / "lovelace").write_text('{"data": {"config": {"cards": [{"entity": "sensor.gone"}]}}}')

    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    data = entry.runtime_data
    await data.task
    unused = {u["entity_id"]: u for u in data.analysis["unused"]}
    assert unused["sensor.gone"]["dashboard"] is True
    assert unused["sensor.old_meter"]["dashboard"] is False
    assert unused["sensor.gone"]["last_seen"] is not None

    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": "keepwise/progress"})
    msg = await client.receive_json()
    assert msg["success"] and msg["result"]["running"] is False and "analysis" not in msg["result"]

    # An integration that did not load keeps its entities in the registry: never deleted.
    broken = MockConfigEntry(domain="broken_integration", title="Broken", state=ConfigEntryState.SETUP_ERROR)
    broken.add_to_hass(hass)
    registry = er.async_get(hass)
    registry.async_get_or_create("sensor", "broken_integration", "gone", suggested_object_id="gone", config_entry=broken)
    keep = {"raw_days": 10, "long_term_days": 0}
    await client.send_json({"id": 2, "type": "keepwise/save", "settings": keep, "leftover_ids": ["sensor.gone"]})
    msg = await client.receive_json()
    assert msg["success"] and msg["result"]["leftover_ids"] == []
    registry.async_remove("sensor.gone")
    await hass.config_entries.async_remove(broken.entry_id)

    # Energy dashboard statistics are always kept.
    with patch("custom_components.keepwise.energy_statistic_ids", return_value={"sensor.old_meter"}):
        await client.send_json({"id": 3, "type": "keepwise/save", "settings": keep, "leftover_ids": ["sensor.old_meter"]})
        msg = await client.receive_json()
    assert msg["success"] and msg["result"]["leftover_ids"] == []

    # An old calculation must be refreshed first.
    data.analysis["generated_at"] -= 2 * 86400
    await client.send_json({"id": 4, "type": "keepwise/save", "settings": keep, "clean_up": True, "leftover_ids": ["sensor.gone"]})
    msg = await client.receive_json()
    assert not msg["success"] and msg["error"]["code"] == "analysis_old"

    assert await hass.config_entries.async_unload(entry.entry_id)
    # Commands stay registered but answer cleanly once Keepwise is unloaded.
    await client.send_json({"id": 5, "type": "keepwise/overview"})
    msg = await client.receive_json()
    assert not msg["success"] and msg["error"]["code"] == "not_loaded"


async def test_diagnostics(recorder_mock, hass: HomeAssistant) -> None:
    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    await entry.runtime_data.task
    from custom_components.keepwise.diagnostics import async_get_config_entry_diagnostics

    result = await async_get_config_entry_diagnostics(hass, entry)
    assert result["version"] == "0.14.3"
    assert "entities" not in result["analysis"] and "unused" not in result["analysis"]
    assert "db_path" not in result["recorder"]


def test_energy_statistic_ids_are_collected() -> None:
    from custom_components.keepwise.usage import _statistic_ids

    prefs = {
        "energy_sources": [
            {"type": "grid", "flow_from": [{"stat_energy_from": "sensor.meter_in", "stat_cost": None}],
             "flow_to": [{"stat_energy_to": "sensor.meter_out"}]},
            {"type": "gas", "stat_energy_from": "sensor.gas"},
        ],
        "device_consumption": [{"stat_consumption": "sensor.fridge"}],
    }
    found: set[str] = set()
    _statistic_ids(prefs, found)
    assert found == {"sensor.meter_in", "sensor.meter_out", "sensor.gas", "sensor.fridge"}


async def test_take_over_and_apply(recorder_mock, hass: HomeAssistant, hass_ws_client) -> None:
    import time

    from homeassistant.components.recorder.models import StatisticMeanType
    from homeassistant.components.recorder.statistics import async_import_statistics
    from homeassistant.helpers import issue_registry as ir
    from homeassistant.util import dt as dt_util

    config_dir = Path(hass.config.config_dir)
    (config_dir / "configuration.yaml").write_text("recorder:\n  purge_keep_days: 10\n")

    hass.states.async_set("sensor.cpu", "1")
    hass.states.async_set("sensor.outdoor", "2")
    start = dt_util.utcnow().replace(minute=0, second=0, microsecond=0)
    for statistic_id in ("sensor.cpu", "sensor.outdoor"):
        async_import_statistics(
            hass,
            {"source": "recorder", "statistic_id": statistic_id, "name": None, "unit_of_measurement": "°C", "unit_class": "temperature",
             "has_mean": True, "mean_type": StatisticMeanType.ARITHMETIC, "has_sum": False},
            [{"start": start - dt_util.dt.timedelta(days=days), "mean": 1.0} for days in (1, 40, 400)],
        )
    await async_wait_recording_done(hass)

    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    with patch(
        "custom_components.keepwise._async_config_errors", return_value=[]
    ):
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done()
    data = entry.runtime_data
    await data.task
    # The take-over runs as a background task next to the analysis: wait for it too.
    await hass.async_block_till_done(wait_background_tasks=True)
    assert data.config_state == "managed"
    assert (config_dir / "configuration.yaml").read_text() == "recorder: !include keepwise_recorder.yaml\n"

    # Raw values for 30 days need purge_keep_days 30: written, restart needed.
    client = await hass_ws_client(hass)
    settings = {"raw_days": 10, "long_term_days": 30, "nightly": True,
                "exceptions": [{"kind": "entity", "id": "sensor.outdoor", "raw_days": 30, "long_term_days": 0}]}
    await client.send_json({"id": 1, "type": "keepwise/save", "settings": settings, "clean_up": True})
    msg = await client.receive_json()
    assert msg["success"], msg
    assert msg["result"]["restart_needed"] is True
    assert msg["result"]["settings"]["nightly"] is True and msg["result"]["settings"]["shrink"] is True
    assert "purge_keep_days: 30" in (config_dir / "keepwise_recorder.yaml").read_text()
    assert ir.async_get(hass).async_get_issue("keepwise", "restart_required")
    assert data.awaiting_restart  # checked again after the next start
    await data.task
    await async_wait_recording_done(hass)

    assert data.error is None, data.error
    summary = data.last_cleanup
    assert summary["long_term_entities"] == 1  # sensor.cpu; sensor.outdoor is kept forever
    assert summary["long_term_rows"] == 2  # 40 and 400 days old

    def _left() -> dict:
        import sqlite3

        con = sqlite3.connect(hass.data["recorder_instance"].db_url.removeprefix("sqlite:///"))
        rows = con.execute(
            "SELECT m.statistic_id, count(*) FROM statistics s JOIN statistics_meta m ON m.id = s.metadata_id "
            "GROUP BY m.statistic_id"
        ).fetchall()
        con.close()
        return dict(rows)

    assert await hass.async_add_executor_job(_left) == {"sensor.cpu": 1, "sensor.outdoor": 3}

    await client.send_json({"id": 2, "type": "keepwise/overview"})
    msg = await client.receive_json()
    result = msg["result"]
    assert result["config"]["state"] == "managed"
    assert result["required_keep_days"] == 30 and result["restart_needed"] is True
    assert result["last_cleanup"]["finished_at"] <= time.time()


def test_backup_location_kinds() -> None:
    from custom_components.keepwise import _agent_kind

    assert _agent_kind("hassio.local") == "local"
    assert _agent_kind("backup.local") == "local"
    assert _agent_kind("hassio.nas_backups") == "disk"
    assert _agent_kind("google_drive.abc") == "remote"
    assert _agent_kind("cloud.cloud") == "remote"
