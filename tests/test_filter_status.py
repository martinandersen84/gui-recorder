"""The panel's recorded / glob_hidden flags must match Home Assistant's real filter.

Every check here rebuilds the recorder's entity filter from the gui_recorder.yaml
that was actually written (homeassistant.helpers.entityfilter.generate_filter, the
same code the recorder runs) and compares the panel's view against it.
"""
from __future__ import annotations

from pathlib import Path
import random

import pytest
import yaml

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.entityfilter import generate_filter

from custom_components.gui_recorder.const import DOMAIN
from custom_components.gui_recorder.yaml_writer import build_filter_blocks

from .conftest import create_states_db, read_generated_yaml

REGISTERED = (
    "light.kitchen",
    "light.hall_power",
    "sensor.oven_power",
    "sensor.fridge_power",
    "sensor.temperature",
    "sensor.weather_wind",
    "switch.plug",
    "binary_sensor.door",
)
UNREGISTERED = "sun.sun"  # live state + rows in the database, no registry entry
OBSOLETE = "sensor.old_power"  # rows in the database only

MANUAL_BLOCKS = {
    "empty": "",
    "event_types_only": "exclude:\n  event_types:\n    - call_service\n",
    "exclude_globs": "exclude:\n  entity_globs:\n    - sensor.*_power\n",
    "exclude_domains": "exclude:\n  domains:\n    - light\n    - sun\n",
    "exclude_domains_and_globs": "exclude:\n  domains:\n    - switch\n  entity_globs:\n    - '*_power'\n",
    "include_domains": "include:\n  domains:\n    - sensor\n",
    "include_globs": "include:\n  entity_globs:\n    - '*.kitchen'\n    - sensor.weather_*\n",
    "include_globs_exclude_globs": (
        "exclude:\n  entity_globs:\n    - '*_power'\n"
        "include:\n  entity_globs:\n    - sensor.oven_*\n    - light.*\n"
    ),
    "include_domains_exclude_domains": (
        "exclude:\n  domains:\n    - light\n    - sensor\n"
        "include:\n  domains:\n    - sensor\n    - switch\n"
    ),
    "include_domains_exclude_globs": (
        "exclude:\n  entity_globs:\n    - sensor.*_power\n"
        "include:\n  domains:\n    - sensor\n    - sun\n"
    ),
}


def _lists(loaded: dict) -> dict[str, list[str]]:
    exclude = loaded.get("exclude") or {}
    include = loaded.get("include") or {}
    return {
        "include_domains": include.get("domains", []),
        "include_entities": include.get("entities", []),
        "exclude_domains": exclude.get("domains", []),
        "exclude_entities": exclude.get("entities", []),
        "include_entity_globs": include.get("entity_globs", []),
        "exclude_entity_globs": exclude.get("entity_globs", []),
    }


def written_filters(config_dir: Path):
    """(recorder filter, manual-domains/globs-only filter) from the YAML on disk."""
    lists = _lists(yaml.safe_load(read_generated_yaml(config_dir)))
    return generate_filter(**lists), generate_filter(**{**lists, "include_entities": [], "exclude_entities": []})


def tree_rows(tree: dict) -> dict[str, dict]:
    rows = [*tree["orphans"], *tree["obsolete"]]
    for device in tree["devices"]:
        rows.extend(device["entities"])
    return {row["entity_id"]: row for row in rows}


async def assert_panel_matches_recorder(ws, config_dir: Path, expected_ids: set[str]) -> dict[str, dict]:
    recorder_filter, manual_filter = written_filters(config_dir)
    rows = tree_rows(await ws.call("get_tree"))
    assert set(rows) == expected_ids
    for entity_id, row in rows.items():
        assert row["recorded"] is recorder_filter(entity_id), f"recorded mismatch for {entity_id}"
        assert row["glob_hidden"] is (not manual_filter(entity_id)), f"glob_hidden mismatch for {entity_id}"
    return rows


@pytest.fixture
async def entities(hass: HomeAssistant, ws, config_dir: Path) -> set[str]:
    """Registered, unregistered-but-live and obsolete entities, all visible in the tree."""
    registry = er.async_get(hass)
    for entity_id in REGISTERED:
        domain, object_id = entity_id.split(".", 1)
        entry = registry.async_get_or_create(domain, "test", f"uid_{object_id}", suggested_object_id=object_id)
        assert entry.entity_id == entity_id
    hass.states.async_set(UNREGISTERED, "above_horizon")
    create_states_db(config_dir / "home-assistant_v2.db", {UNREGISTERED: 2, OBSOLETE: 1})
    await ws.call("analyze_db")
    return {*REGISTERED, UNREGISTERED, OBSOLETE}


async def test_include_domains_only_reports_and_rescues(hass: HomeAssistant, ws, config_dir: Path, entities) -> None:
    """The reported bug: an allow-list style manual block."""
    await ws.call("set_manual_exclusions", yaml_text="include:\n  domains:\n    - sensor\n")

    rows = tree_rows(await ws.call("get_tree"))
    assert rows["sensor.temperature"]["recorded"] is True
    assert rows["sensor.temperature"]["glob_hidden"] is False
    # Home Assistant records sensor.* only, so the light is left out by the user's own filter.
    assert rows["light.kitchen"]["recorded"] is False
    assert rows["light.kitchen"]["glob_hidden"] is True

    result = await ws.call("set_entity", entity_id="light.kitchen", recorded=True)
    assert result["changed"] is True
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert loaded["include"] == {"entities": ["light.kitchen"], "domains": ["sensor"]}
    recorder_filter, _ = written_filters(config_dir)
    assert recorder_filter("light.kitchen") is True
    assert recorder_filter("light.hall_power") is False

    rows = tree_rows(await ws.call("get_tree"))
    assert rows["light.kitchen"]["recorded"] is True
    assert rows["light.kitchen"]["glob_hidden"] is True

    result = await ws.call("set_entity", entity_id="light.kitchen", recorded=False)
    assert result["changed"] is True
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert loaded["include"] == {"domains": ["sensor"]}
    assert loaded["exclude"] == {"entities": ["light.kitchen"]}
    recorder_filter, _ = written_filters(config_dir)
    assert recorder_filter("light.kitchen") is False


async def test_exclude_domains_are_ignored_next_to_include_filters(
    hass: HomeAssistant, ws, config_dir: Path, entities
) -> None:
    """entityfilter case 4: with an include domain/glob, exclude.domains has no effect."""
    await ws.call("set_manual_exclusions", yaml_text=MANUAL_BLOCKS["include_domains_exclude_domains"])

    rows = await assert_panel_matches_recorder(ws, config_dir, entities)
    # In both exclude.domains and include.domains: Home Assistant records it.
    assert rows["sensor.temperature"]["recorded"] is True
    assert rows["sensor.temperature"]["glob_hidden"] is False
    # Not hidden by exclude.domains (ignored) but by not being in include.domains.
    assert rows["light.kitchen"]["recorded"] is False
    assert rows["light.kitchen"]["glob_hidden"] is True
    assert rows["binary_sensor.door"]["glob_hidden"] is True


@pytest.mark.parametrize("manual_yaml", MANUAL_BLOCKS.values(), ids=MANUAL_BLOCKS.keys())
async def test_single_toggles_match_the_written_filter(
    hass: HomeAssistant, ws, config_dir: Path, entities, manual_yaml: str
) -> None:
    await ws.call("set_manual_exclusions", yaml_text=manual_yaml)
    await assert_panel_matches_recorder(ws, config_dir, entities)

    rng = random.Random(1234)
    ordered = sorted(entities)
    # Every entity both ways first, then a random walk over the same switches.
    steps = [(entity_id, wanted) for wanted in (True, False, True) for entity_id in ordered]
    steps += [(rng.choice(ordered), rng.random() < 0.5) for _ in range(40)]

    for entity_id, wanted in steps:
        await ws.call("set_entity", entity_id=entity_id, recorded=wanted)
        recorder_filter, _ = written_filters(config_dir)
        assert recorder_filter(entity_id) is wanted, f"{entity_id} -> {wanted} not honoured by the written YAML"
        rows = await assert_panel_matches_recorder(ws, config_dir, entities)
        assert rows[entity_id]["recorded"] is wanted


@pytest.mark.parametrize("manual_yaml", MANUAL_BLOCKS.values(), ids=MANUAL_BLOCKS.keys())
async def test_bulk_actions_never_rescue_but_stay_consistent(
    hass: HomeAssistant, ws, config_dir: Path, entities, manual_yaml: str
) -> None:
    await ws.call("set_manual_exclusions", yaml_text=manual_yaml)
    _, manual_filter = written_filters(config_dir)
    ordered = sorted(entities)
    left_out = {entity_id for entity_id in ordered if not manual_filter(entity_id)}

    await ws.call("set_entities_bulk", entity_ids=ordered, recorded=False)
    rows = await assert_panel_matches_recorder(ws, config_dir, entities)
    assert not any(row["recorded"] for row in rows.values())

    await ws.call("set_entities_bulk", entity_ids=ordered, recorded=True)
    rows = await assert_panel_matches_recorder(ws, config_dir, entities)
    assert {entity_id for entity_id, row in rows.items() if not row["recorded"]} == left_out
    assert "entities" not in (yaml.safe_load(read_generated_yaml(config_dir)).get("include") or {})

    # Mixed: rescue one by hand, then bulk again - the rescue survives a bulk ON
    # and is dropped by a bulk OFF.
    if left_out:
        rescued = sorted(left_out)[0]
        await ws.call("set_entity", entity_id=rescued, recorded=True)
        await ws.call("set_entities_bulk", entity_ids=ordered, recorded=True)
        rows = await assert_panel_matches_recorder(ws, config_dir, entities)
        assert rows[rescued]["recorded"] is True
        await ws.call("set_entities_bulk", entity_ids=ordered, recorded=False)
        rows = await assert_panel_matches_recorder(ws, config_dir, entities)
        assert not any(row["recorded"] for row in rows.values())


async def test_device_toggle_does_not_rescue_entities_left_out_by_include(
    hass: HomeAssistant, ws, config_dir: Path
) -> None:
    from pytest_homeassistant_custom_component.common import MockConfigEntry

    config_entry = MockConfigEntry(domain="test")
    config_entry.add_to_hass(hass)
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=config_entry.entry_id, identifiers={("test", "plug")}, name="Plug"
    )
    registry = er.async_get(hass)
    for domain, object_id in (("sensor", "plug_power"), ("switch", "plug")):
        registry.async_get_or_create(
            domain, "test", f"uid_{object_id}", suggested_object_id=object_id, device_id=device.id, config_entry=config_entry
        )
    await ws.call("set_manual_exclusions", yaml_text="include:\n  domains:\n    - sensor\n")

    result = await ws.call("set_device", device_id=device.id, recorded=True)
    assert result["changed"] is False
    rows = await assert_panel_matches_recorder(ws, config_dir, {"sensor.plug_power", "switch.plug"})
    assert rows["sensor.plug_power"]["recorded"] is True
    assert rows["switch.plug"]["recorded"] is False
    assert rows["switch.plug"]["glob_hidden"] is True

    # The single-entity toggle is the explicit way in.
    await ws.call("set_entity", entity_id="switch.plug", recorded=True)
    rows = await assert_panel_matches_recorder(ws, config_dir, {"sensor.plug_power", "switch.plug"})
    assert rows["switch.plug"]["recorded"] is True


async def test_view_follows_changes_of_the_manual_block(hass: HomeAssistant, ws, config_dir: Path, entities) -> None:
    """Rescues made under one manual block must not corrupt the view under the next."""
    for manual_yaml in (
        MANUAL_BLOCKS["include_domains"],
        MANUAL_BLOCKS["exclude_globs"],
        MANUAL_BLOCKS["empty"],
        MANUAL_BLOCKS["include_globs_exclude_globs"],
        MANUAL_BLOCKS["exclude_domains"],
        MANUAL_BLOCKS["include_domains_exclude_domains"],
    ):
        await ws.call("set_manual_exclusions", yaml_text=manual_yaml)
        await assert_panel_matches_recorder(ws, config_dir, entities)
        for entity_id in ("light.kitchen", "sensor.oven_power", "switch.plug"):
            await ws.call("set_entity", entity_id=entity_id, recorded=True)
            recorder_filter, _ = written_filters(config_dir)
            assert recorder_filter(entity_id) is True
        await ws.call("set_entity", entity_id="sensor.temperature", recorded=False)
        await assert_panel_matches_recorder(ws, config_dir, entities)

    # With no domain/glob filter left, include.entities must not be written at all:
    # on its own it would turn the recorder into an allow-list.
    await ws.call("set_manual_exclusions", yaml_text="")
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert "include" not in loaded
    assert hass.data[DOMAIN]["data"]["rescued_entities"]
    rows = await assert_panel_matches_recorder(ws, config_dir, entities)
    assert not any(row["glob_hidden"] for row in rows.values())


@pytest.mark.parametrize("manual_yaml", MANUAL_BLOCKS.values(), ids=MANUAL_BLOCKS.keys())
async def test_written_yaml_comes_from_the_shared_helper(
    hass: HomeAssistant, ws, config_dir: Path, entities, manual_yaml: str
) -> None:
    await ws.call("set_manual_exclusions", yaml_text=manual_yaml)
    await ws.call("set_entity", entity_id="light.kitchen", recorded=True)
    await ws.call("set_entity", entity_id="sensor.temperature", recorded=False)

    exclude_block, include_block = build_filter_blocks(hass.data[DOMAIN]["data"])
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert loaded["exclude"] == exclude_block
    assert loaded.get("include", {}) == include_block
    # Key order is part of the file format: entities first.
    if "entities" in exclude_block:
        assert next(iter(exclude_block)) == "entities"
    if "entities" in include_block:
        assert next(iter(include_block)) == "entities"


async def test_malformed_entity_ids_do_not_break_the_panel(hass: HomeAssistant, ws, config_dir: Path) -> None:
    """Home Assistant's filter raises on ids without a domain; old database rows can have them."""
    create_states_db(config_dir / "home-assistant_v2.db", {"garbage": 2, "sensor.ok": 1})
    await ws.call("analyze_db")

    for manual_yaml in (MANUAL_BLOCKS["include_domains"], MANUAL_BLOCKS["exclude_domains"]):
        await ws.call("set_manual_exclusions", yaml_text=manual_yaml)
        rows = tree_rows(await ws.call("get_tree"))
        assert rows["garbage"]["recorded"] is True
        assert rows["garbage"]["glob_hidden"] is False
        # Never offered a rescue: an invalid id in include.entities would be rejected
        # by the recorder's config validation.
        await ws.call("set_entity", entity_id="garbage", recorded=True)
        assert "garbage" not in hass.data[DOMAIN]["data"]["rescued_entities"]
