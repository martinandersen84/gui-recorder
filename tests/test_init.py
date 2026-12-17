"""Set up Keepwise in a real (test) Home Assistant and call the panel's websocket API."""

from pathlib import Path

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.components.recorder.common import async_wait_recording_done

from homeassistant.core import HomeAssistant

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


async def test_setup_and_overview(recorder_mock, hass: HomeAssistant, hass_ws_client, hass_storage) -> None:
    hass.states.async_set("sensor.outdoor", "5")
    hass.states.async_set("sensor.outdoor", "6")
    await async_wait_recording_done(hass)

    entry = MockConfigEntry(domain="keepwise", title="Keepwise")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    await hass.data["keepwise"].task  # first analysis runs on setup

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
    await client.send_json({"id": 3, "type": "keepwise/settings/save", "settings": new})
    msg = await client.receive_json()
    assert msg["success"], msg
    await client.send_json({"id": 4, "type": "keepwise/settings/save", "settings": {"raw_days": 0}})
    msg = await client.receive_json()
    assert not msg["success"] and msg["error"]["code"] == "invalid_settings"
    await client.send_json({"id": 5, "type": "keepwise/overview"})
    msg = await client.receive_json()
    assert msg["result"]["settings_saved"] is True
    assert msg["result"]["settings"]["exceptions"][0]["raw_days"] == 365

    await client.send_json({"id": 6, "type": "keepwise/analyze"})
    msg = await client.receive_json()
    assert msg["success"]
    await hass.data["keepwise"].task

    assert await hass.config_entries.async_unload(entry.entry_id)
    assert "keepwise" not in hass.data.get("frontend_panels", {})

    # Removing Keepwise deletes its stored analysis and settings.
    assert "keepwise.analysis" in hass_storage and "keepwise.settings" in hass_storage
    assert await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert "keepwise.analysis" not in hass_storage
    assert "keepwise.settings" not in hass_storage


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
    data = hass.data["keepwise"]
    await data.task
    assert "sensor.gone" in [u["entity_id"] for u in data.analysis["unused"]]

    client = await hass_ws_client(hass)
    # Entities that still exist are never deleted.
    await client.send_json({"id": 1, "type": "keepwise/unused/delete", "entity_ids": ["sensor.kept"]})
    msg = await client.receive_json()
    assert not msg["success"] and msg["error"]["code"] == "nothing_to_delete"

    await client.send_json({"id": 2, "type": "keepwise/unused/delete", "entity_ids": ["sensor.gone", "sensor.kept"]})
    msg = await client.receive_json()
    assert msg["success"], msg
    assert msg["result"]["entity_ids"] == ["sensor.gone"]
    await data.task
    assert data.error is None
    assert "sensor.gone" not in [u["entity_id"] for u in data.analysis["unused"]]
    assert data.analysis["entities"].get("sensor.kept")

    assert await hass.config_entries.async_unload(entry.entry_id)
