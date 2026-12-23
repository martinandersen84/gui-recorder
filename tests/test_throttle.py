"""create_throttled_sensor drives Home Assistant's own Filter config flow (#23).

The Filter integration depends on the recorder, so these tests run the real one,
writing to a SQLite file.
"""
from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import pytest
import yaml

from homeassistant.components.recorder import get_instance
from homeassistant.core import HomeAssistant

from custom_components.gui_recorder.const import DOMAIN

from .conftest import read_generated_yaml

SOURCE = "sensor.oven_power"


@pytest.fixture
def recorder_db_url(tmp_path: Path) -> str:
    """Make the recorder test fixture use a database file instead of memory."""
    return f"sqlite:///{tmp_path / 'home-assistant_v2.db'}"


@pytest.fixture
def source(recorder_mock, hass: HomeAssistant) -> str:
    hass.states.async_set(
        SOURCE,
        "12.5",
        {"friendly_name": "Oven power", "unit_of_measurement": "W", "state_class": "measurement"},
    )
    return SOURCE


async def test_creates_filter_helper_and_excludes_source(hass: HomeAssistant, ws, config_dir: Path, source: str) -> None:
    result = await ws.call("create_throttled_sensor", entity_id=source, window_seconds=90)
    await hass.async_block_till_done()

    assert result["ok"] is True
    assert result["entity_id"] == "sensor.oven_power_throttled"
    assert result["excluded_source"] is True
    assert result["filtered_glob_hidden"] is False
    assert result["restart_required"] is True

    # A regular Filter helper, as if it had been added from the UI.
    (entry,) = hass.config_entries.async_entries("filter")
    assert entry.entry_id == result["entry_id"]
    assert entry.options["entity_id"] == source
    assert entry.options["filter"] == "time_throttle"
    assert entry.options["window_size"] == {"hours": 0, "minutes": 1, "seconds": 30}
    assert float(hass.states.get(result["entity_id"]).state) == 12.5

    # Only the raw sensor is left out of the recorder.
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {"entities": [source]}
    assert hass.data[DOMAIN]["data"]["pending_restart"] is True


async def test_tree_links_source_and_throttled_copy(hass: HomeAssistant, ws, source: str) -> None:
    created = await ws.call("create_throttled_sensor", entity_id=source, window_seconds=60)
    # The source has no registry entry, so it is only listed once it has rows.
    await hass.async_block_till_done()
    await get_instance(hass).async_block_till_done()
    await ws.call("analyze_db")

    tree = await ws.call("get_tree")
    assert tree["filter_flow_supported"] is True
    rows = {row["entity_id"]: row for row in tree["orphans"]}

    (link,) = rows[source]["filters"]
    assert link["entity_id"] == created["entity_id"]
    assert link["window_seconds"] == 60
    assert rows[source]["recorded"] is False
    assert rows[created["entity_id"]]["filter_of"] == source
    assert rows[created["entity_id"]]["recorded"] is True


async def test_source_can_stay_recorded(hass: HomeAssistant, ws, config_dir: Path, source: str) -> None:
    result = await ws.call(
        "create_throttled_sensor", entity_id=source, window_seconds=60, name="Slow oven", exclude_source=False
    )

    assert result["ok"] is True
    assert result["entity_id"] == "sensor.slow_oven"
    assert result["excluded_source"] is False
    assert result["restart_required"] is False
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {}
    assert not hass.data[DOMAIN]["data"].get("pending_restart")


@pytest.mark.parametrize(
    ("manual_yaml", "hidden"),
    [
        ("exclude:\n  entity_globs:\n    - sensor.*_throttled\n", True),
        ("exclude:\n  entity_globs:\n    - sensor.*_power\n", False),
        # An allow-list that does not match the new sensor leaves it out too.
        ("include:\n  entity_globs:\n    - sensor.*_power\n", True),
        ("include:\n  domains:\n    - sensor\n", False),
    ],
)
async def test_reports_when_manual_filters_leave_the_copy_out(
    hass: HomeAssistant, ws, source: str, manual_yaml: str, hidden: bool
) -> None:
    assert (await ws.call("set_manual_exclusions", yaml_text=manual_yaml))["ok"] is True

    result = await ws.call("create_throttled_sensor", entity_id=source, window_seconds=60)

    assert result["ok"] is True
    assert result["filtered_glob_hidden"] is hidden


@pytest.mark.parametrize(
    ("entity_id", "state"),
    [
        ("switch.oven", "1"),  # not a sensor
        ("sensor.oven_mode", "grill"),  # not numeric
        ("sensor.missing", None),  # no state at all
    ],
)
async def test_unsuitable_sources_are_rejected(
    hass: HomeAssistant, ws, config_dir: Path, entity_id: str, state: str | None
) -> None:
    if state is not None:
        hass.states.async_set(entity_id, state)

    result = await ws.call("create_throttled_sensor", entity_id=entity_id, window_seconds=60)

    assert result["ok"] is False
    assert result["error"]
    assert hass.config_entries.async_entries("filter") == []
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {}


async def test_identical_helper_is_not_created_twice(hass: HomeAssistant, ws, config_dir: Path, source: str) -> None:
    first = await ws.call("create_throttled_sensor", entity_id=source, window_seconds=60, exclude_source=False)
    assert first["ok"] is True

    second = await ws.call("create_throttled_sensor", entity_id=source, window_seconds=60)

    assert second["ok"] is False
    assert "already exists" in second["error"]
    assert len(hass.config_entries.async_entries("filter")) == 1
    # Nothing was created, so the source must keep being recorded.
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {}


async def test_yaml_fallback_without_filter_config_flow(hass: HomeAssistant, ws, config_dir: Path, source: str) -> None:
    with patch("custom_components.gui_recorder.websocket_api.async_filter_flow_supported", return_value=False):
        result = await ws.call("create_throttled_sensor", entity_id=source, window_seconds=90)

    assert result["ok"] is False
    assert result["unsupported"] is True
    (sensor,) = yaml.safe_load(result["yaml"])["sensor"]
    assert sensor == {
        "platform": "filter",
        "name": "Oven power throttled",
        "entity_id": source,
        "filters": [{"filter": "time_throttle", "window_size": "00:01:30"}],
    }
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {}
