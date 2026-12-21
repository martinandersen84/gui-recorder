"""End-to-end checks against a real recorder writing to a SQLite file.

Nothing is mocked here: the config entry is set up through Home Assistant (with
the real frontend, so the sidebar panel is registered too), states are recorded
by the real recorder, purges go through the real recorder services and the
analysis reads the real database file.

Needs the frontend package matching the installed Home Assistant core
(home-assistant-frontend); the whole module is skipped without it.
"""
from __future__ import annotations

from pathlib import Path
import time
from unittest.mock import patch

import pytest
import yaml

from homeassistant.components.recorder import get_instance, purge
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entityfilter import convert_include_exclude_filter
from homeassistant.setup import async_setup_component

from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.gui_recorder.const import DOMAIN

from .conftest import read_generated_yaml

pytest.importorskip("hass_frontend")


@pytest.fixture
def recorder_db_url(tmp_path: Path) -> str:
    """Make the recorder test fixture use a database file instead of memory."""
    return f"sqlite:///{tmp_path / 'home-assistant_v2.db'}"


@pytest.fixture
async def entry(recorder_mock, hass: HomeAssistant, config_dir: Path) -> MockConfigEntry:
    """Set the integration up the way Home Assistant does, from a config entry."""
    assert await async_setup_component(hass, "websocket_api", {})
    config_entry = MockConfigEntry(domain=DOMAIN, title="GUI Recorder", data={})
    config_entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(config_entry.entry_id)
    await hass.async_block_till_done()
    return config_entry


@pytest.fixture
async def client(hass: HomeAssistant, entry, hass_ws_client):
    ws_client = await hass_ws_client(hass)
    counter = {"id": 0}

    async def call(msg_type: str, **payload):
        counter["id"] += 1
        await ws_client.send_json({"id": counter["id"], "type": f"gui_recorder/{msg_type}", **payload})
        response = await ws_client.receive_json()
        assert response["success"], response
        return response["result"]

    return call


async def _record(hass: HomeAssistant, entity_id: str, values: list[str]) -> None:
    for value in values:
        hass.states.async_set(entity_id, value)
    await hass.async_block_till_done()
    await get_instance(hass).async_block_till_done()


async def test_setup_entry_writes_yaml_and_serves_the_tree(hass: HomeAssistant, client, config_dir: Path) -> None:
    assert (config_dir / "gui_recorder.yaml").exists()
    tree = await client("get_tree")
    assert tree["pending_restart"] is False
    assert tree["version"]


async def test_panel_is_registered_and_its_script_is_served(hass: HomeAssistant, entry, hass_client) -> None:
    from custom_components.gui_recorder.const import PANEL_MODULE_URL, PANEL_URL_PATH

    panel = hass.data["frontend_panels"][PANEL_URL_PATH]
    assert panel.require_admin is True

    http_client = await hass_client()
    response = await http_client.get(PANEL_MODULE_URL)
    assert response.status == 200
    assert "customElements.define(\"gui-recorder-panel\"" in await response.text()


async def test_analyze_and_purge_entity_on_a_real_database(hass: HomeAssistant, client, config_dir: Path) -> None:
    await _record(hass, "sensor.noisy", [str(i) for i in range(6)])
    await _record(hass, "sensor.quiet", ["1", "2"])

    result = await client("analyze_db")
    stats = result["stats"]
    assert stats["error"] is None
    assert stats["entity_counts"]["sensor.noisy"] == 6
    assert stats["entity_counts"]["sensor.quiet"] == 2
    assert stats["db_size_bytes"] > 0

    result = await client("purge_entity", entity_id="sensor.noisy")
    assert result["ok"] is True
    # Auto-update is on by default, so fresh statistics come back with the purge.
    assert "sensor.noisy" not in result["stats"]["entity_counts"]
    assert result["stats"]["entity_counts"]["sensor.quiet"] == 2


async def test_purge_entity_without_auto_update_leaves_stats_alone(hass: HomeAssistant, client) -> None:
    await _record(hass, "sensor.noisy", ["1", "2", "3"])
    before = (await client("analyze_db"))["stats"]

    await client("set_auto_update_data", auto_update_data=False)
    result = await client("purge_entity", entity_id="sensor.noisy")
    assert result["stats"] is None
    assert (await client("get_tree"))["stats"]["generated_at"] == before["generated_at"]

    # The rows are really gone once the analysis is run by hand.
    after = (await client("analyze_db"))["stats"]
    assert "sensor.noisy" not in after["entity_counts"]


async def test_purge_excluded_entities_on_a_real_database(hass: HomeAssistant, client) -> None:
    await _record(hass, "sensor.noisy", ["1", "2", "3"])
    await _record(hass, "sensor.keep", ["1", "2"])
    await client("set_entity", entity_id="sensor.noisy", recorded=False)

    result = await client("purge_excluded_entities")
    assert result["purged_entities"] == 1

    counts = (await client("analyze_db"))["stats"]["entity_counts"]
    assert "sensor.noisy" not in counts
    assert counts["sensor.keep"] == 2


async def test_purge_larger_than_one_recorder_batch_reports_final_stats(hass: HomeAssistant, client) -> None:
    """The recorder purges in batches; the statistics must not be taken after the first one.

    Each batch is slowed down to what a real one takes: with a handful of rows they
    would all be over before anything could look at the database.
    """
    get_instance(hass).max_bind_vars = 2
    await _record(hass, "sensor.noisy", [str(i) for i in range(10)])
    await _record(hass, "sensor.quiet", ["1", "2"])
    real_purge = purge.purge_entity_data

    def slow_purge(*args):
        time.sleep(0.2)
        return real_purge(*args)

    with patch.object(purge, "purge_entity_data", slow_purge):
        result = await client("purge_entity", entity_id="sensor.noisy")
    assert "sensor.noisy" not in result["stats"]["entity_counts"]
    assert result["stats"]["entity_counts"]["sensor.quiet"] == 2


async def test_purge_obsolete_entities_on_a_real_database(hass: HomeAssistant, client) -> None:
    get_instance(hass).max_bind_vars = 2
    for entity_id in ("sensor.gone_a", "sensor.gone_b", "sensor.keep"):
        await _record(hass, entity_id, [str(i) for i in range(7)])
    hass.states.async_remove("sensor.gone_a")
    hass.states.async_remove("sensor.gone_b")
    await hass.async_block_till_done()
    await client("analyze_db")
    obsolete = [row["entity_id"] for row in (await client("get_tree"))["obsolete"]]
    assert sorted(obsolete) == ["sensor.gone_a", "sensor.gone_b"]

    # sensor.keep stands for an entity that came back after the panel was loaded.
    result = await client("purge_obsolete_entities", entity_ids=[*obsolete, "sensor.keep"])

    assert result["purged_entities"] == 2
    assert result["skipped_entities"] == 1
    assert "sensor.gone_a" not in result["stats"]["entity_counts"]
    assert "sensor.gone_b" not in result["stats"]["entity_counts"]
    assert result["stats"]["entity_counts"]["sensor.keep"] == 7
    assert (await client("get_tree"))["obsolete"] == []


async def test_purge_all_with_repack(hass: HomeAssistant, client) -> None:
    await _record(hass, "sensor.keep", ["1", "2"])
    await client("set_repack_after_manual_purge", repack_after_manual_purge=True)

    result = await client("purge_all")
    assert result == {"ok": True, "refresh_required": True, "keep_days": 10, "repacked": True}
    tree = await client("get_tree")
    assert tree["repack_in_progress"] is False
    # Recent data is inside the retention window and must survive.
    assert (await client("analyze_db"))["stats"]["entity_counts"]["sensor.keep"] == 2


async def test_generated_yaml_is_accepted_by_the_recorder_schema(hass: HomeAssistant, client, config_dir: Path) -> None:
    from homeassistant.components.recorder import CONFIG_SCHEMA

    await client("set_entities_bulk", entity_ids=["sensor.a", "sensor.b"], recorded=False)
    await client("set_manual_exclusions", yaml_text="exclude:\n  entity_globs:\n    - '*_power'\n  domains:\n    - automation\n  event_types:\n    - call_service\n")
    await client("set_entity", entity_id="sensor.oven_power", recorded=True)
    await client("set_global_options", purge_keep_days=30, auto_purge=True, auto_repack=False, commit_interval=10)

    loaded = yaml.safe_load(read_generated_yaml(config_dir))
    validated = CONFIG_SCHEMA({"recorder": loaded})["recorder"]
    assert validated["purge_keep_days"] == 30

    entity_filter = convert_include_exclude_filter(validated).get_filter()
    assert entity_filter("sensor.oven_power") is True      # rescued
    assert entity_filter("sensor.fridge_power") is False   # hidden by the glob
    assert entity_filter("automation.x") is False
    assert entity_filter("sensor.a") is False
    assert entity_filter("light.kitchen") is True


async def test_unload_entry(hass: HomeAssistant, entry) -> None:
    assert await hass.config_entries.async_unload(entry.entry_id)


LEGACY_CONFIG = """\
homeassistant:
  name: Home

recorder:
  db_url: sqlite:////share/ha/history.db
  purge_keep_days: 30
  commit_interval: 15
  include:
    domains:
      - sensor
  exclude:
    entities:
      - sensor.noisy
    entity_globs:
      - sensor.*_debug

logger:
  default: warning
"""


async def test_full_migration_of_an_allow_list_config(hass: HomeAssistant, client, config_dir: Path) -> None:
    """Import -> disable -> enable, then check the result is what the recorder would load."""
    from homeassistant.components.recorder import CONFIG_SCHEMA

    (config_dir / "configuration.yaml").write_text(LEGACY_CONFIG, encoding="utf-8")
    for entity_id in ("sensor.temp", "sensor.noisy", "sensor.cpu_debug", "light.kitchen"):
        hass.states.async_set(entity_id, "1")
    await hass.async_block_till_done()
    await get_instance(hass).async_block_till_done()
    await client("analyze_db")

    # Steps 2 and 3 are refused until the import has run.
    assert (await client("disable_legacy"))["ok"] is False
    assert (await client("enable_gui"))["ok"] is False
    assert (config_dir / "configuration.yaml").read_text(encoding="utf-8") == LEGACY_CONFIG

    imported = await client("import_legacy")
    assert imported["ok"] is True
    assert imported["imported"]["db_url"] == "sqlite:////share/ha/history.db"
    assert (await client("disable_legacy"))["ok"] is True
    assert (await client("enable_gui"))["ok"] is True

    config_text = (config_dir / "configuration.yaml").read_text(encoding="utf-8")
    top_level = yaml.safe_load(config_text.replace("!include gui_recorder.yaml", "included"))
    assert top_level == {"homeassistant": {"name": "Home"}, "logger": {"default": "warning"}, "recorder": "included"}

    generated = yaml.safe_load(read_generated_yaml(config_dir))
    validated = CONFIG_SCHEMA({"recorder": generated})["recorder"]
    assert validated["db_url"] == "sqlite:////share/ha/history.db"
    assert validated["purge_keep_days"] == 30
    assert validated["commit_interval"] == 15

    # The panel must agree with the filter the recorder builds from that file.
    entity_filter = convert_include_exclude_filter(validated).get_filter()
    tree = await client("get_tree")
    rows = {row["entity_id"]: row for row in tree["orphans"] + tree["obsolete"]}
    for entity_id in ("sensor.temp", "sensor.noisy", "sensor.cpu_debug", "light.kitchen"):
        assert rows[entity_id]["recorded"] is entity_filter(entity_id), entity_id
    assert rows["light.kitchen"]["recorded"] is False

    # Switching on an entity outside the allow-list records it, and only it.
    await client("set_entity", entity_id="light.kitchen", recorded=True)
    validated = CONFIG_SCHEMA({"recorder": yaml.safe_load(read_generated_yaml(config_dir))})["recorder"]
    entity_filter = convert_include_exclude_filter(validated).get_filter()
    assert entity_filter("light.kitchen") is True
    assert entity_filter("light.hall") is False
    assert entity_filter("sensor.temp") is True
    assert entity_filter("sensor.noisy") is False


async def test_migration_refuses_a_config_with_tags(hass: HomeAssistant, client, config_dir: Path) -> None:
    config = "recorder:\n  purge_keep_days: 30\n  exclude:\n    entities: !include recorder_excluded.yaml\n"
    (config_dir / "configuration.yaml").write_text(config, encoding="utf-8")
    (config_dir / "recorder_excluded.yaml").write_text("- sensor.noisy\n", encoding="utf-8")
    await client("set_entity", entity_id="sensor.already_excluded", recorded=False)

    result = await client("import_legacy")
    assert result["ok"] is False
    assert "!include" in result["error"]
    assert "sensor.noisy" not in result["error"]

    assert (await client("disable_legacy"))["ok"] is False
    assert (await client("enable_gui"))["ok"] is False
    assert (config_dir / "configuration.yaml").read_text(encoding="utf-8") == config
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {"entities": ["sensor.already_excluded"]}


async def test_full_migration_keeps_a_secret_db_url(hass: HomeAssistant, client, config_dir: Path) -> None:
    """A '!secret' db_url goes through all three steps unresolved, and HA still resolves it."""
    from homeassistant.components.recorder import CONFIG_SCHEMA
    from homeassistant.util.yaml import Secrets, load_yaml

    secret_url = "sqlite:////share/ha/history.db"
    (config_dir / "configuration.yaml").write_text(
        "recorder:\n  db_url: !secret recorder_db\n  purge_keep_days: 30\n", encoding="utf-8"
    )
    (config_dir / "secrets.yaml").write_text(f"recorder_db: {secret_url}\n", encoding="utf-8")

    imported = await client("import_legacy")
    assert imported["ok"] is True
    assert imported["imported"]["db_url"] == "!secret recorder_db"
    assert (await client("disable_legacy"))["ok"] is True
    assert (await client("enable_gui"))["ok"] is True
    assert secret_url not in read_generated_yaml(config_dir)

    # What the recorder gets at the next start: configuration.yaml -> gui_recorder.yaml -> secrets.yaml.
    loaded = load_yaml(config_dir / "configuration.yaml", Secrets(config_dir))
    validated = CONFIG_SCHEMA({"recorder": loaded["recorder"]})["recorder"]
    assert validated["db_url"] == secret_url
    assert validated["purge_keep_days"] == 30


async def test_toggle_made_during_a_real_analysis_is_kept(hass: HomeAssistant, client, config_dir: Path) -> None:
    import asyncio
    import threading
    from unittest.mock import patch

    from custom_components.gui_recorder import db_stats
    from custom_components.gui_recorder.websocket_api import _set_entity_recorded_state

    await _record(hass, "sensor.noisy", [str(i) for i in range(20)])

    started = threading.Event()
    release = threading.Event()
    real_analyze = db_stats._analyze_recorder_db

    def slow_analyze(engine) -> dict:
        # The real query, held open the way a large database would hold it.
        started.set()
        assert release.wait(10)
        return real_analyze(engine)

    with patch.object(db_stats, "_analyze_recorder_db", new=slow_analyze):
        analysis = asyncio.create_task(client("analyze_db"))
        while not started.is_set():
            await asyncio.sleep(0.01)
        # The user flips a switch in the panel while the analysis is still running.
        await _set_entity_recorded_state(hass, "sensor.noisy", False)
        release.set()
        await analysis

    assert hass.data[DOMAIN]["data"]["excluded_entities"] == ["sensor.noisy"]
    assert hass.data[DOMAIN]["data"]["stats"]["entity_counts"]["sensor.noisy"] == 20
    assert yaml.safe_load(read_generated_yaml(config_dir))["exclude"] == {"entities": ["sensor.noisy"]}
