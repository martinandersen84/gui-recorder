"""Child devices have no manufacturer or model of their own (#34).

Reading them logs a deprecation warning from Home Assistant and stops working in
2027.9, so the panel takes both from the parent device instead.
"""
from __future__ import annotations

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er

pytestmark = pytest.mark.skipif(
    not hasattr(dr.DeviceRegistry, "async_get_or_create_child"),
    reason="this Home Assistant release has no child devices",
)


async def test_child_devices_use_the_parent_manufacturer_and_model(
    hass: HomeAssistant, ws, caplog: pytest.LogCaptureFixture
) -> None:
    config_entry = MockConfigEntry(domain="test")
    config_entry.add_to_hass(hass)
    devices = dr.async_get(hass)
    parent = devices.async_get_or_create(
        config_entry_id=config_entry.entry_id,
        identifiers={("test", "bridge")},
        name="Bridge",
        manufacturer="Acme",
        model="B1",
    )
    named_child = devices.async_get_or_create_child(
        config_entry_id=config_entry.entry_id,
        identifiers={("test", "bulb")},
        name="Bulb",
        parent_device_id=parent.id,
    )
    unnamed_child = devices.async_get_or_create_child(
        config_entry_id=config_entry.entry_id,
        identifiers={("test", "plug")},
        parent_device_id=parent.id,
    )
    entities = er.async_get(hass)
    for device, unique_id in ((parent, "bridge_status"), (named_child, "bulb_power"), (unnamed_child, "plug_power")):
        entities.async_get_or_create(
            "sensor", "test", unique_id, device_id=device.id, config_entry=config_entry
        )

    tree = await ws.call("get_tree")

    rows = {dev["device_id"]: dev for dev in tree["devices"]}
    assert rows[parent.id]["manufacturer"] == "Acme"
    assert rows[parent.id]["model"] == "B1"
    assert rows[named_child.id]["name"] == "Bulb"
    assert (rows[named_child.id]["manufacturer"], rows[named_child.id]["model"]) == ("Acme", "B1")
    # A child without a name of its own shows its parent's.
    assert rows[unnamed_child.id]["name"] == "Bridge"
    assert (rows[unnamed_child.id]["manufacturer"], rows[unnamed_child.id]["model"]) == ("Acme", "B1")
    assert "ChildDeviceEntry" not in caplog.text
