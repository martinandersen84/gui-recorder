"""Issue #30: deleting every obsolete record at once must never touch an entity that exists."""
from __future__ import annotations

from pathlib import Path

from pytest_homeassistant_custom_component.common import async_mock_service

from homeassistant.core import CoreState, HomeAssistant
from homeassistant.helpers import entity_registry as er

from custom_components.gui_recorder.const import DOMAIN

from .conftest import create_states_db


async def test_only_entities_that_no_longer_exist_are_purged(hass: HomeAssistant, ws, config_dir: Path) -> None:
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    create_states_db(config_dir / "home-assistant_v2.db", {"sensor.gone": 3})
    er.async_get(hass).async_get_or_create("sensor", "test", "uid", suggested_object_id="registered")
    hass.states.async_set("sun.sun", "above_horizon")

    result = await ws.call("purge_obsolete_entities", entity_ids=["sensor.gone", "sensor.registered", "sun.sun"])

    assert [call.data for call in purge_entities] == [{"entity_id": ["sensor.gone"], "keep_days": 0}]
    assert result["purged_entities"] == 1
    assert result["skipped_entities"] == 2
    assert result["repacked"] is False
    assert result["stats"]["error"] is None


async def test_an_invalid_id_does_not_block_the_rest(hass: HomeAssistant, ws, config_dir: Path) -> None:
    """The recorder service rejects the whole call if a single entity id is not valid."""
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    create_states_db(config_dir / "home-assistant_v2.db", {"sensor.gone": 3})

    result = await ws.call("purge_obsolete_entities", entity_ids=["sensor.gone", "sensor._old_style_", "no_domain"])

    assert purge_entities[0].data["entity_id"] == ["sensor.gone"]
    assert result["purged_entities"] == 1
    assert result["skipped_entities"] == 2


async def test_nothing_obsolete_never_reaches_the_recorder(hass: HomeAssistant, ws, config_dir: Path) -> None:
    """purge_entities without targets matches every entity, so it must not be called at all."""
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    purge = async_mock_service(hass, "recorder", "purge")
    create_states_db(config_dir / "home-assistant_v2.db", {"sun.sun": 1})
    hass.states.async_set("sun.sun", "above_horizon")
    await ws.call("set_repack_after_manual_purge", repack_after_manual_purge=True)

    for entity_ids in ([], ["sun.sun"]):
        result = await ws.call("purge_obsolete_entities", entity_ids=entity_ids)
        assert result["purged_entities"] == 0
        assert result["repacked"] is False

    assert purge_entities == []
    assert purge == []


async def test_repack_and_auto_update_settings_are_honoured(hass: HomeAssistant, ws, config_dir: Path) -> None:
    async_mock_service(hass, "recorder", "purge_entities")
    purge = async_mock_service(hass, "recorder", "purge")
    await ws.call("set_repack_after_manual_purge", repack_after_manual_purge=True)
    await ws.call("set_auto_update_data", auto_update_data=False)

    result = await ws.call("purge_obsolete_entities", entity_ids=["sensor.gone"])

    assert [call.data for call in purge] == [{"keep_days": 36500, "repack": True}]
    assert result["repacked"] is True
    assert result["stats"] is None
    assert hass.data[DOMAIN]["data"]["repack_in_progress"] is False


async def test_refused_while_home_assistant_is_starting(hass: HomeAssistant, ws) -> None:
    """Entities that have not loaded yet are indistinguishable from obsolete ones."""
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    hass.set_state(CoreState.starting)
    try:
        await ws.send_json({"id": 1, "type": "gui_recorder/purge_obsolete_entities", "entity_ids": ["sensor.gone"]})
        response = await ws.receive_json()
    finally:
        hass.set_state(CoreState.running)

    assert response["success"] is False
    assert response["error"]["code"] == "not_running"
    assert purge_entities == []
