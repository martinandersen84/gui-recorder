"""Importing a legacy recorder config must fail closed (issue #27).

A legacy config that cannot be read safely (Home Assistant YAML tags such as
!secret / !include, invalid YAML, a missing included file) used to be imported
as if it were empty: storage was overwritten with empty values and steps 2 and 3
were unblocked, which made Home Assistant start a new empty database.
"""
from __future__ import annotations

import copy
from pathlib import Path

import pytest
import yaml

from homeassistant.core import HomeAssistant
from homeassistant.util.yaml import Secrets, load_yaml

from custom_components.gui_recorder.const import DOMAIN

from .conftest import read_generated_yaml

SECRET_VALUE = "sqlite:////secret/location/ha.db"

INLINE_SECRET = """\
homeassistant:
  name: Home

recorder:
  db_url: !secret recorder_db
  purge_keep_days: 30
  exclude:
    entities:
      - sensor.x

logger:
  default: info
"""

HEALTHY_RECORDER = """\
db_url: sqlite:////share/ha/home-assistant_v2.db
purge_keep_days: 30
commit_interval: 15
auto_repack: false
exclude:
  entities:
    - sensor.b
    - sensor.a
  domains:
    - media_player
  entity_globs:
    - sensor.*_power
  event_types:
    - call_service
include:
  domains:
    - light
"""


def _indent(text: str) -> str:
    return "".join(f"  {line}\n" for line in text.splitlines())


def _snapshot(config_dir: Path) -> dict[str, bytes]:
    """Every file below the config dir with its exact content."""
    return {
        str(path.relative_to(config_dir)): path.read_bytes()
        for path in sorted(config_dir.rglob("*"))
        if path.is_file()
    }


async def _seed_storage(hass: HomeAssistant, ws) -> dict:
    """Give storage non-default values so an unwanted overwrite is visible."""
    await ws.call("set_entities_bulk", entity_ids=["sensor.keep_me"], recorded=False)
    result = await ws.call("set_manual_exclusions", yaml_text="exclude:\n  domains:\n    - camera\n")
    assert result["ok"] is True
    await ws.call("set_global_options", purge_keep_days=7, auto_purge=True, auto_repack=True, commit_interval=5)
    return copy.deepcopy(hass.data[DOMAIN]["data"])


async def _assert_import_refused(hass: HomeAssistant, ws, config_dir: Path, *needles: str) -> dict:
    """Import must fail, leave storage and every file alone and keep steps 2/3 blocked."""
    storage_before = await _seed_storage(hass, ws)
    files_before = _snapshot(config_dir)

    status = await ws.call("get_migration_status")
    assert status["legacy_detected"] is True
    assert status["legacy_parse_error"]

    result = await ws.call("import_legacy")
    assert result["ok"] is False
    assert "storage_updates" not in result
    for needle in needles:
        assert needle in result["error"], result["error"]
    assert result["error"] == status["legacy_parse_error"]

    assert hass.data[DOMAIN]["data"] == storage_before
    assert hass.data[DOMAIN]["data"]["legacy_imported_at"] is None
    assert hass.data[DOMAIN]["data"]["excluded_entities"] == ["sensor.keep_me"]
    assert "camera" in hass.data[DOMAIN]["data"]["manual_exclusions_yaml"]

    for step in ("disable_legacy", "enable_gui"):
        blocked = await ws.call(step)
        assert blocked["ok"] is False, step
        assert blocked["error"]

    assert _snapshot(config_dir) == files_before
    assert hass.data[DOMAIN]["data"] == storage_before

    tree = await ws.call("get_tree")
    assert tree["migration"]["legacy_imported_at"] is None
    assert tree["migration"]["legacy_parse_error"] == result["error"]
    return result


async def test_inline_secret_db_url_is_carried_over_unresolved(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text(INLINE_SECRET, encoding="utf-8")
    (config_dir / "secrets.yaml").write_text(f"recorder_db: {SECRET_VALUE}\n", encoding="utf-8")

    status = await ws.call("get_migration_status")
    assert status["legacy_parse_error"] is None
    assert status["legacy_summary"]["db_url"] == "!secret recorder_db"

    result = await ws.call("import_legacy")
    assert result["ok"] is True
    data = hass.data[DOMAIN]["data"]
    assert data["db_url"] == "!secret recorder_db"
    assert data["excluded_entities"] == ["sensor.x"]

    # Written back as the reference, unquoted, so Home Assistant resolves it itself...
    generated = config_dir / "gui_recorder.yaml"
    assert "\ndb_url: !secret recorder_db\n" in read_generated_yaml(config_dir)
    assert load_yaml(generated, Secrets(config_dir))["db_url"] == SECRET_VALUE

    # ...while the secret is never resolved here: not in the answer, the status, storage or the file.
    status = await ws.call("get_migration_status")
    for haystack in (repr(result), repr(status), repr(data), read_generated_yaml(config_dir)):
        assert SECRET_VALUE not in haystack


async def test_env_var_db_url_is_carried_over_unresolved(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder.yaml\n", encoding="utf-8")
    (config_dir / "recorder.yaml").write_text("db_url: !env_var RECORDER_DB_URL\npurge_keep_days: 30\n", encoding="utf-8")

    result = await ws.call("import_legacy")
    assert result["ok"] is True
    assert hass.data[DOMAIN]["data"]["db_url"] == "!env_var RECORDER_DB_URL"
    assert "\ndb_url: !env_var RECORDER_DB_URL\n" in read_generated_yaml(config_dir)


@pytest.mark.parametrize(
    ("db_url", "needle"),
    [
        ("!include db_url.yaml", "!include"),
        ("!secret", "!secret"),
        ("!secret [a, b]", "!secret"),
    ],
)
async def test_other_tagged_db_urls_are_refused(hass: HomeAssistant, ws, config_dir: Path, db_url: str, needle: str) -> None:
    (config_dir / "configuration.yaml").write_text(INLINE_SECRET.replace("!secret recorder_db", db_url), encoding="utf-8")

    await _assert_import_refused(hass, ws, config_dir, "configuration.yaml", needle, "db_url", "literal")


async def test_status_reports_no_error_for_a_healthy_config(hass: HomeAssistant, ws, config_dir: Path) -> None:
    status = await ws.call("get_migration_status")
    assert status["legacy_detected"] is False
    assert status["legacy_parse_error"] is None

    (config_dir / "configuration.yaml").write_text("recorder:\n" + _indent(HEALTHY_RECORDER), encoding="utf-8")
    status = await ws.call("get_migration_status")
    assert status["legacy_detected"] is True
    assert status["legacy_parse_error"] is None
    assert status["legacy_summary"]["exclude_entities_count"] == 2


@pytest.mark.parametrize(
    ("recorder_yaml", "needles"),
    [
        ("purge_keep_days: 30\nexclude: !include recorder_exclude.yaml\n", ("recorder.yaml", "!include", "exclude")),
        ("purge_keep_days: !env_var KEEP_DAYS\n", ("recorder.yaml", "!env_var", "purge_keep_days")),
        ("exclude:\n  entities:\n    - sensor.x\n    - !secret hidden_entity\n", ("recorder.yaml", "!secret", "exclude.entities")),
        ("exclude:\n  entities: !include_dir_merge_list excluded/\n", ("recorder.yaml", "!include_dir_merge_list")),
    ],
)
async def test_included_file_with_tags_is_refused(
    hass: HomeAssistant, ws, config_dir: Path, recorder_yaml: str, needles: tuple[str, ...]
) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder.yaml\n", encoding="utf-8")
    (config_dir / "recorder.yaml").write_text(recorder_yaml, encoding="utf-8")

    await _assert_import_refused(hass, ws, config_dir, *needles)


async def test_missing_included_file_is_refused(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder.yaml\n", encoding="utf-8")

    result = await _assert_import_refused(hass, ws, config_dir, "recorder.yaml", "does not exist")

    status = await ws.call("get_migration_status")
    # The old, never displayed field keeps carrying the same text.
    assert status["legacy_message"] == result["error"]


async def test_included_directory_is_refused(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder\n", encoding="utf-8")
    (config_dir / "recorder").mkdir()

    await _assert_import_refused(hass, ws, config_dir, "recorder", "could not be read")


async def test_other_include_tags_on_the_recorder_key_are_refused(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include_dir_merge_named recorder/\n", encoding="utf-8")

    await _assert_import_refused(hass, ws, config_dir, "configuration.yaml", "!include_dir_merge_named")


@pytest.mark.parametrize(
    "block",
    [
        "recorder:\n  purge_keep_days: 30\n  exclude:\n    entities:\n      - sensor.x\n     - sensor.y\n",
        "recorder:\n  db_url: 'sqlite:////share/ha.db\n  purge_keep_days: 30\n",
        "recorder:\n  exclude: {entities: [sensor.x\n",
    ],
)
async def test_broken_inline_yaml_is_refused(hass: HomeAssistant, ws, config_dir: Path, block: str) -> None:
    (config_dir / "configuration.yaml").write_text("homeassistant:\n  name: Home\n\n" + block, encoding="utf-8")

    result = await _assert_import_refused(hass, ws, config_dir, "configuration.yaml", "not valid YAML", "line ")
    # Line numbers refer to configuration.yaml, not to the extracted block.
    line = int(result["error"].split("line ")[1].split(":")[0].split(")")[0])
    assert line > 3


async def test_broken_included_yaml_is_refused(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder.yaml\n", encoding="utf-8")
    (config_dir / "recorder.yaml").write_text("purge_keep_days: 30\nexclude:\n  entities:\n    - sensor.x\n   - sensor.y\n", encoding="utf-8")

    await _assert_import_refused(hass, ws, config_dir, "recorder.yaml", "not valid YAML")


@pytest.mark.parametrize(
    ("recorder_yaml", "needle"),
    [
        ("- purge_keep_days: 30\n", "mapping"),
        ("just some text\n", "mapping"),
        ("exclude:\n  - sensor.x\n", "exclude"),
        ("exclude:\n  domains:\n    - {a: 1}\n", "exclude.domains"),
        ("include:\n  entity_globs: 5\n", "include.entity_globs"),
    ],
)
async def test_config_with_an_unexpected_shape_is_refused(
    hass: HomeAssistant, ws, config_dir: Path, recorder_yaml: str, needle: str
) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder.yaml\n", encoding="utf-8")
    (config_dir / "recorder.yaml").write_text(recorder_yaml, encoding="utf-8")

    await _assert_import_refused(hass, ws, config_dir, "recorder.yaml", needle)


async def test_unreferenced_recorder_yaml_with_tags_is_refused(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("logger:\n  default: info\n", encoding="utf-8")
    (config_dir / "recorder.yaml").write_text("purge_keep_days: !secret recorder_days\n", encoding="utf-8")

    await _assert_import_refused(hass, ws, config_dir, "recorder.yaml", "!secret")


async def test_import_works_once_the_tag_is_replaced(hass: HomeAssistant, ws, config_dir: Path) -> None:
    config = config_dir / "configuration.yaml"
    config.write_text(INLINE_SECRET.replace("!secret recorder_db", "!include db_url.yaml"), encoding="utf-8")
    assert (await ws.call("import_legacy"))["ok"] is False

    config.write_text(INLINE_SECRET.replace("!secret recorder_db", "sqlite:////share/ha.db"), encoding="utf-8")
    result = await ws.call("import_legacy")
    assert result["ok"] is True

    data = hass.data[DOMAIN]["data"]
    assert data["legacy_imported_at"]
    assert data["db_url"] == "sqlite:////share/ha.db"
    assert data["purge_keep_days"] == 30
    assert data["excluded_entities"] == ["sensor.x"]
    status = await ws.call("get_migration_status")
    assert status["legacy_parse_error"] is None
    assert status["legacy_imported_at"] == data["legacy_imported_at"]


@pytest.mark.parametrize("block", ["recorder:\n", "recorder:\n\nlogger:\n  default: info\n", "recorder: {}\n", "recorder: !include recorder.yaml\n"])
async def test_empty_recorder_config_is_still_importable(hass: HomeAssistant, ws, config_dir: Path, block: str) -> None:
    (config_dir / "configuration.yaml").write_text(block, encoding="utf-8")
    (config_dir / "recorder.yaml").write_text("# nothing configured\n", encoding="utf-8")

    status = await ws.call("get_migration_status")
    assert status["legacy_detected"] is True
    assert status["legacy_parse_error"] is None

    result = await ws.call("import_legacy")
    assert result["ok"] is True
    assert result["imported"]["excluded_entities"] == 0
    assert hass.data[DOMAIN]["data"]["legacy_imported_at"]
    assert hass.data[DOMAIN]["data"]["purge_keep_days"] == 10


def _assert_healthy_import(hass: HomeAssistant, result: dict, config_dir: Path) -> None:
    assert result["ok"] is True
    assert result["imported"] == {
        "excluded_entities": 2,
        "purge_keep_days": 30,
        "auto_purge": None,
        "auto_repack": False,
        "commit_interval": 15,
        "manual_exclusions": True,
        "db_url": "sqlite:////share/ha/home-assistant_v2.db",
    }
    assert result["unsupported"] == {
        "exclude_domains_count": 1,
        "exclude_globs_count": 1,
        "exclude_event_types_count": 1,
        "include_entities_count": 0,
        "include_domains_count": 1,
        "include_globs_count": 0,
    }

    data = hass.data[DOMAIN]["data"]
    assert data["legacy_imported_at"]
    assert data["excluded_entities"] == ["sensor.a", "sensor.b"]
    assert data["purge_keep_days"] == 30
    assert data["commit_interval"] == 15
    assert data["auto_purge"] is True
    assert data["auto_repack"] is False
    assert data["db_url"] == "sqlite:////share/ha/home-assistant_v2.db"
    assert yaml.safe_load(data["manual_exclusions_yaml"]) == {
        "exclude": {"domains": ["media_player"], "entity_globs": ["sensor.*_power"], "event_types": ["call_service"]},
        "include": {"domains": ["light"]},
    }

    assert yaml.safe_load(read_generated_yaml(config_dir)) == {
        "auto_purge": True,
        "auto_repack": False,
        "purge_keep_days": 30,
        "commit_interval": 15,
        "db_url": "sqlite:////share/ha/home-assistant_v2.db",
        "exclude": {
            "entities": ["sensor.a", "sensor.b"],
            "domains": ["media_player"],
            "entity_globs": ["sensor.*_power"],
            "event_types": ["call_service"],
        },
        "include": {"domains": ["light"]},
    }


async def test_healthy_inline_config_imports_as_before(hass: HomeAssistant, ws, config_dir: Path) -> None:
    config = config_dir / "configuration.yaml"
    config.write_text("homeassistant:\n  name: Home\n\nrecorder:\n" + _indent(HEALTHY_RECORDER) + "\nlogger:\n  default: info\n", encoding="utf-8")
    await _seed_storage(hass, ws)

    result = await ws.call("import_legacy")
    _assert_healthy_import(hass, result, config_dir)
    assert result["source"] == str(config)

    # With the import done, step 2 is no longer blocked.
    disabled = await ws.call("disable_legacy")
    assert disabled["ok"] is True
    assert "# recorder:" in config.read_text(encoding="utf-8")


async def test_healthy_included_config_imports_as_before(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder.yaml\n", encoding="utf-8")
    (config_dir / "recorder.yaml").write_text(HEALTHY_RECORDER, encoding="utf-8")
    await _seed_storage(hass, ws)

    result = await ws.call("import_legacy")
    _assert_healthy_import(hass, result, config_dir)
    assert result["source"] == "recorder.yaml"


async def test_aliases_do_not_hide_tags_or_loop(hass: HomeAssistant, ws, config_dir: Path) -> None:
    (config_dir / "configuration.yaml").write_text("recorder: !include recorder.yaml\n", encoding="utf-8")
    (config_dir / "recorder.yaml").write_text(
        "exclude: &filters\n  entities:\n    - !secret hidden_entity\ninclude: *filters\nloop: &loop\n  - *loop\n",
        encoding="utf-8",
    )

    await _assert_import_refused(hass, ws, config_dir, "recorder.yaml", "exclude.entities[0]: !secret")


async def test_single_values_in_place_of_lists_are_imported(hass: HomeAssistant, ws, config_dir: Path) -> None:
    """Home Assistant accepts a bare value where a list is expected; so does the import.

    These used to be imported one character at a time.
    """
    (config_dir / "configuration.yaml").write_text(
        "recorder:\n"
        "  exclude:\n"
        "    entities: sensor.x, sensor.y\n"
        "    domains: automation\n"
        "  include:\n"
        "    entity_globs: sensor.*_power\n",
        encoding="utf-8",
    )

    result = await ws.call("import_legacy")
    assert result["ok"] is True, result

    data = hass.data[DOMAIN]["data"]
    assert data["excluded_entities"] == ["sensor.x", "sensor.y"]
    assert yaml.safe_load(data["manual_exclusions_yaml"]) == {
        "exclude": {"domains": ["automation"]},
        "include": {"entity_globs": ["sensor.*_power"]},
    }
