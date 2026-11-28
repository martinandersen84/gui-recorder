"""Issue #26: purging an entity or a device must honour "Auto-update data after purge"."""
from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

from pytest_homeassistant_custom_component.common import MockConfigEntry, async_mock_service

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er

from custom_components.gui_recorder import websocket_api as gui_ws
from custom_components.gui_recorder.const import DOMAIN

from .conftest import create_states_db

ANALYZE = "custom_components.gui_recorder.websocket_api.async_analyze_db"


def _stored_stats(hass: HomeAssistant) -> dict:
    return hass.data[DOMAIN]["data"]["stats"]


async def _seed_stats(hass: HomeAssistant, ws, config_dir: Path) -> str:
    """Analyse a small database once so there are stored stats to compare against."""
    create_states_db(config_dir / "home-assistant_v2.db", {"sensor.a": 3, "sensor.b": 1})
    result = await ws.call("analyze_db")
    assert result["stats"]["error"] is None
    generated_at = _stored_stats(hass)["generated_at"]
    assert generated_at
    return generated_at


def _register_device(hass: HomeAssistant) -> str:
    """Register one device with two entities and return its device id."""
    entry = MockConfigEntry(domain="test")
    entry.add_to_hass(hass)
    device = dr.async_get(hass).async_get_or_create(config_entry_id=entry.entry_id, identifiers={("test", "dev1")})
    entity_registry = er.async_get(hass)
    for object_id in ("a", "b"):
        entity_registry.async_get_or_create(
            "sensor", "test", f"uid_{object_id}", suggested_object_id=object_id, config_entry=entry, device_id=device.id
        )
    # An entity of another device must not be purged.
    entity_registry.async_get_or_create("sensor", "test", "uid_other", suggested_object_id="other", config_entry=entry)
    return device.id


async def test_purge_entity_skips_analysis_when_auto_update_is_off(hass: HomeAssistant, ws, config_dir: Path) -> None:
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    generated_at = await _seed_stats(hass, ws, config_dir)
    await ws.call("set_auto_update_data", auto_update_data=False)

    with patch(ANALYZE, wraps=gui_ws.async_analyze_db) as analyze:
        result = await ws.call("purge_entity", entity_id="sensor.a")

    assert len(purge_entities) == 1
    assert purge_entities[0].data == {"entity_id": ["sensor.a"], "keep_days": 0}
    assert result == {"ok": True, "refresh_required": True, "stats": None}
    analyze.assert_not_called()
    assert _stored_stats(hass)["generated_at"] == generated_at


async def test_purge_entity_analyses_when_auto_update_is_on(hass: HomeAssistant, ws, config_dir: Path) -> None:
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    generated_at = await _seed_stats(hass, ws, config_dir)
    assert hass.data[DOMAIN]["data"]["auto_update_data"] is True

    with patch(ANALYZE, wraps=gui_ws.async_analyze_db) as analyze:
        result = await ws.call("purge_entity", entity_id="sensor.a")

    assert len(purge_entities) == 1
    assert result["ok"] is True
    assert result["refresh_required"] is True
    assert result["stats"]["error"] is None
    assert result["stats"]["entity_counts"] == {"sensor.a": 3, "sensor.b": 1}
    analyze.assert_called_once()
    assert result["stats"]["generated_at"] != generated_at
    assert _stored_stats(hass)["generated_at"] == result["stats"]["generated_at"]


async def test_purge_entity_analyses_when_setting_is_missing(hass: HomeAssistant, ws, config_dir: Path) -> None:
    """Storage written before the setting existed behaves as enabled."""
    async_mock_service(hass, "recorder", "purge_entities")
    await _seed_stats(hass, ws, config_dir)
    hass.data[DOMAIN]["data"].pop("auto_update_data")

    result = await ws.call("purge_entity", entity_id="sensor.a")
    assert result["stats"]["entity_counts"] == {"sensor.a": 3, "sensor.b": 1}


async def test_purge_device_skips_analysis_when_auto_update_is_off(hass: HomeAssistant, ws, config_dir: Path) -> None:
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    device_id = _register_device(hass)
    generated_at = await _seed_stats(hass, ws, config_dir)
    await ws.call("set_auto_update_data", auto_update_data=False)

    with patch(ANALYZE, wraps=gui_ws.async_analyze_db) as analyze:
        result = await ws.call("purge_device", device_id=device_id)

    assert len(purge_entities) == 1
    assert purge_entities[0].data == {"entity_id": ["sensor.a", "sensor.b"], "keep_days": 0}
    assert result == {"ok": True, "refresh_required": True, "purged_entities": 2, "stats": None}
    analyze.assert_not_called()
    assert _stored_stats(hass)["generated_at"] == generated_at


async def test_purge_device_analyses_when_auto_update_is_on(hass: HomeAssistant, ws, config_dir: Path) -> None:
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    device_id = _register_device(hass)
    generated_at = await _seed_stats(hass, ws, config_dir)

    with patch(ANALYZE, wraps=gui_ws.async_analyze_db) as analyze:
        result = await ws.call("purge_device", device_id=device_id)

    assert len(purge_entities) == 1
    assert purge_entities[0].data == {"entity_id": ["sensor.a", "sensor.b"], "keep_days": 0}
    assert result["purged_entities"] == 2
    assert result["stats"]["error"] is None
    assert result["stats"]["entity_counts"] == {"sensor.a": 3, "sensor.b": 1}
    analyze.assert_called_once()
    assert result["stats"]["generated_at"] != generated_at
    assert _stored_stats(hass)["generated_at"] == result["stats"]["generated_at"]


async def test_purge_device_without_entities_skips_analysis_when_auto_update_is_off(
    hass: HomeAssistant, ws, config_dir: Path
) -> None:
    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    generated_at = await _seed_stats(hass, ws, config_dir)
    await ws.call("set_auto_update_data", auto_update_data=False)

    result = await ws.call("purge_device", device_id="does-not-exist")

    assert purge_entities == []
    assert result == {"ok": True, "refresh_required": True, "purged_entities": 0, "stats": None}
    assert _stored_stats(hass)["generated_at"] == generated_at
