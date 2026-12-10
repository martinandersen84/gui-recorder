"""The panel lists each entity under the name the user sees in Home Assistant."""
from __future__ import annotations

from pytest_homeassistant_custom_component.common import MockConfigEntry

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er


def _add_entities(hass: HomeAssistant, prefix: str, **create_kwargs) -> dict[str, str]:
    """Register one entity per naming case and return their entity ids."""
    registry = er.async_get(hass)
    original_only = registry.async_get_or_create(
        "sensor",
        "test",
        f"{prefix}_original",
        suggested_object_id=f"{prefix}_original",
        original_name="Factory name",
        **create_kwargs,
    )
    renamed = registry.async_get_or_create(
        "sensor",
        "test",
        f"{prefix}_renamed",
        suggested_object_id=f"{prefix}_renamed",
        original_name="Factory name",
        **create_kwargs,
    )
    registry.async_update_entity(renamed.entity_id, name="Kitchen temperature")
    unnamed = registry.async_get_or_create(
        "sensor",
        "test",
        f"{prefix}_unnamed",
        suggested_object_id=f"{prefix}_unnamed",
        **create_kwargs,
    )
    return {
        "original_only": original_only.entity_id,
        "renamed": renamed.entity_id,
        "unnamed": unnamed.entity_id,
    }


def _assert_names(rows: list[dict], entity_ids: dict[str, str]) -> None:
    names = {row["entity_id"]: row["name"] for row in rows}
    assert names == {
        entity_ids["original_only"]: "Factory name",
        entity_ids["renamed"]: "Kitchen temperature",
        entity_ids["unnamed"]: entity_ids["unnamed"],
    }


async def test_entity_without_device_uses_user_name(hass: HomeAssistant, ws) -> None:
    entity_ids = _add_entities(hass, "orphan")

    tree = await ws.call("get_tree")

    assert tree["devices"] == []
    _assert_names(tree["orphans"], entity_ids)


async def test_device_entity_uses_user_name(hass: HomeAssistant, ws) -> None:
    config_entry = MockConfigEntry(domain="test")
    config_entry.add_to_hass(hass)
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=config_entry.entry_id,
        identifiers={("test", "thermostat")},
        name="Thermostat",
    )
    entity_ids = _add_entities(hass, "device", device_id=device.id, config_entry=config_entry)

    tree = await ws.call("get_tree")

    assert tree["orphans"] == []
    assert [dev["device_id"] for dev in tree["devices"]] == [device.id]
    _assert_names(tree["devices"][0]["entities"], entity_ids)


async def test_child_device_has_no_manufacturer_or_model(hass: HomeAssistant, ws, caplog) -> None:
    config_entry = MockConfigEntry(domain="test")
    config_entry.add_to_hass(hass)
    registry = dr.async_get(hass)
    parent = registry.async_get_or_create(
        config_entry_id=config_entry.entry_id,
        identifiers={("test", "hub")},
        manufacturer="Acme",
    )
    child = registry.async_get_or_create_child(
        config_entry_id=config_entry.entry_id,
        identifiers={("test", "zone")},
        name="Zone",
        parent_device_id=parent.id,
    )
    _add_entities(hass, "child", device_id=child.id, config_entry=config_entry)

    tree = await ws.call("get_tree")

    assert tree["devices"][0]["manufacturer"] is None
    assert tree["devices"][0]["model"] is None
    assert "ChildDeviceEntry" not in caplog.text

