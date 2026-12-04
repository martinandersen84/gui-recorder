"""MariaDB/MySQL and PostgreSQL recorder backends (issue #17).

Setup no longer refuses a non-SQLite recorder, the migration carries a server
db_url over unchanged, and the password in it never reaches the browser.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
import yaml

from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType

from custom_components.gui_recorder import db_stats
from custom_components.gui_recorder.config_flow import GuiRecorderConfigFlow
from custom_components.gui_recorder.const import DOMAIN
from custom_components.gui_recorder.yaml_writer import async_write_yaml

from .conftest import read_generated_yaml

SERVER_URLS = [
    "mysql://homeassistant:s3cret-pw@core-mariadb/homeassistant?charset=utf8mb4",
    "postgresql://homeassistant:s3cret-pw@db.local:5432/homeassistant",
]


@pytest.mark.parametrize("db_url", SERVER_URLS)
async def test_server_db_url_is_imported_and_masked_in_the_panel(
    hass: HomeAssistant, ws, config_dir: Path, db_url: str
) -> None:
    (config_dir / "configuration.yaml").write_text(
        f"recorder:\n  db_url: {db_url}\n  purge_keep_days: 14\n", encoding="utf-8"
    )

    status = await ws.call("get_migration_status")
    assert status["legacy_parse_error"] is None
    summary = status["legacy_summary"]
    for shown in (summary["db_url"], summary["supported_import"]["db_url"]):
        assert "s3cret-pw" not in shown
        assert "***" in shown

    result = await ws.call("import_legacy")
    assert result["ok"] is True
    assert "s3cret-pw" not in str(result)

    # Server-side the real URL is kept, and the recorder gets it unchanged.
    assert hass.data[DOMAIN]["data"]["db_url"] == db_url
    assert yaml.safe_load(read_generated_yaml(config_dir))["db_url"] == db_url


async def test_stored_tag_reference_is_written_verbatim(hass: HomeAssistant, gui_recorder, config_dir: Path) -> None:
    gui_recorder["data"]["db_url"] = "!secret recorder_db_url"
    await async_write_yaml(hass)

    # Unquoted, so Home Assistant resolves it instead of using the literal text.
    assert "\ndb_url: !secret recorder_db_url\n" in read_generated_yaml(config_dir)


async def _run_user_step(hass: HomeAssistant, recorder) -> dict:
    # The step itself, without loading the integration's frontend/recorder dependencies.
    flow = GuiRecorderConfigFlow()
    flow.hass = hass
    flow.handler = DOMAIN
    flow.context = {"source": "user"}
    with patch.object(db_stats, "_get_recorder_instance", return_value=recorder):
        return await flow.async_step_user()


async def test_config_flow_accepts_a_non_sqlite_recorder(hass: HomeAssistant) -> None:
    result = await _run_user_step(hass, SimpleNamespace(db_url=SERVER_URLS[0], engine=None))
    assert result["type"] is FlowResultType.CREATE_ENTRY


async def test_config_flow_waits_for_the_recorder(hass: HomeAssistant) -> None:
    result = await _run_user_step(hass, None)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "recorder_not_ready"


@pytest.mark.parametrize(
    ("db_url", "expected"),
    [
        (SERVER_URLS[0], "mysql://homeassistant:***@core-mariadb/homeassistant?charset=utf8mb4"),
        ("!secret recorder_db_url", "!secret recorder_db_url"),
        (None, None),
    ],
)
def test_display_db_url(db_url: str | None, expected: str | None) -> None:
    assert db_stats.display_db_url(db_url) == expected
