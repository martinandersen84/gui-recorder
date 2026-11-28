"""Baseline behaviour that every change must keep working."""
from __future__ import annotations

from pathlib import Path

import yaml

from homeassistant.core import HomeAssistant

from custom_components.gui_recorder.const import DOMAIN
from custom_components.gui_recorder.yaml_writer import parse_manual_exclusions

from .conftest import read_generated_yaml


async def test_default_yaml_is_valid_recorder_config(hass: HomeAssistant, ws, config_dir: Path) -> None:
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert loaded == {
        "auto_purge": True,
        "auto_repack": True,
        "purge_keep_days": 10,
        "commit_interval": 5,
        "exclude": {},
    }


async def test_toggle_entity_off_and_on(hass: HomeAssistant, ws, config_dir: Path) -> None:
    hass.states.async_set("sensor.noisy", "1")

    result = await ws.call("set_entity", entity_id="sensor.noisy", recorded=False)
    assert result["changed"] is True
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {"entities": ["sensor.noisy"]}
    assert hass.data[DOMAIN]["data"]["pending_restart"] is True

    tree = await ws.call("get_tree")
    assert tree["matched_exclusions"] == ["sensor.noisy"]

    result = await ws.call("set_entity", entity_id="sensor.noisy", recorded=True)
    assert result["changed"] is True
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {}


async def test_bulk_toggle(hass: HomeAssistant, ws, config_dir: Path) -> None:
    result = await ws.call("set_entities_bulk", entity_ids=["sensor.b", "sensor.a", "sensor.a"], recorded=False)
    assert result["changed"] is True
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"]["entities"] == ["sensor.a", "sensor.b"]


async def test_unmatched_exclusions_are_reported_and_removed(hass: HomeAssistant, ws, config_dir: Path) -> None:
    hass.states.async_set("sensor.alive", "1")
    await ws.call("set_entities_bulk", entity_ids=["sensor.alive", "sensor.gone"], recorded=False)

    tree = await ws.call("get_tree")
    assert tree["unmatched_exclusions"] == ["sensor.gone"]

    result = await ws.call("remove_unmatched_exclusions")
    assert result["removed"] == ["sensor.gone"]
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"]["entities"] == ["sensor.alive"]


async def test_global_options_are_written(hass: HomeAssistant, ws, config_dir: Path) -> None:
    await ws.call("set_global_options", purge_keep_days=30, auto_purge=False, auto_repack=True, commit_interval=10)
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert loaded["purge_keep_days"] == 30
    assert loaded["commit_interval"] == 10
    assert loaded["auto_purge"] is False
    # auto_repack is meaningless without auto_purge and is forced off.
    assert loaded["auto_repack"] is False


async def test_manual_exclusions_validation(hass: HomeAssistant, ws, config_dir: Path) -> None:
    bad = await ws.call("set_manual_exclusions", yaml_text="exclude:\n  entities:\n    - sensor.x\n")
    assert bad["ok"] is False

    good = await ws.call("set_manual_exclusions", yaml_text="exclude:\n  entity_globs:\n    - '*_power'\n")
    assert good["ok"] is True
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert loaded["exclude"] == {"entity_globs": ["*_power"]}


async def test_rescue_entity_hidden_by_manual_glob(hass: HomeAssistant, ws, config_dir: Path) -> None:
    hass.states.async_set("sensor.oven_power", "1")
    hass.states.async_set("sensor.fridge_power", "1")
    await ws.call("set_manual_exclusions", yaml_text="exclude:\n  entity_globs:\n    - sensor.*_power\n")

    await ws.call("set_entity", entity_id="sensor.oven_power", recorded=True)
    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    assert loaded["include"] == {"entities": ["sensor.oven_power"]}

    # Bulk actions never rescue: they would override the user's globs wholesale.
    result = await ws.call("set_entities_bulk", entity_ids=["sensor.fridge_power"], recorded=True)
    assert result["changed"] is False


def test_parse_manual_exclusions_rejects_unknown_keys() -> None:
    assert parse_manual_exclusions("") == {}
    assert parse_manual_exclusions("include:\n  domains: [sensor]\n") == {"include": {"domains": ["sensor"]}}
    for text in ("- a\n", "purge_keep_days: 3\n", "exclude:\n  nope: [a]\n", "exclude: [a]\n", "exclude:\n  domains: sensor\n"):
        try:
            parse_manual_exclusions(text)
        except ValueError:
            continue
        raise AssertionError(f"accepted invalid block: {text!r}")


async def test_analyze_db_counts_rows(hass: HomeAssistant, ws, config_dir: Path) -> None:
    from .conftest import create_states_db

    create_states_db(config_dir / "home-assistant_v2.db", {"sensor.a": 3, "sensor.b": 1})
    hass.states.async_set("sensor.a", "1")

    result = await ws.call("analyze_db")
    assert result["stats"]["error"] is None
    assert result["stats"]["entity_counts"] == {"sensor.a": 3, "sensor.b": 1}

    tree = await ws.call("get_tree")
    assert tree["stats"]["total_rows"] == 4
    # sensor.b has rows but no entity behind it any more.
    assert [row["entity_id"] for row in tree["obsolete"]] == ["sensor.b"]


async def test_purge_excluded_entities_calls_recorder(hass: HomeAssistant, ws, config_dir: Path) -> None:
    from pytest_homeassistant_custom_component.common import async_mock_service

    purge_entities = async_mock_service(hass, "recorder", "purge_entities")
    await ws.call("set_entities_bulk", entity_ids=["sensor.a", "sensor.b"], recorded=False)

    result = await ws.call("purge_excluded_entities")
    assert result["purged_entities"] == 2
    assert len(purge_entities) == 1
    assert purge_entities[0].data == {"entity_id": ["sensor.a", "sensor.b"], "keep_days": 0}
