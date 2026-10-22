"""Shared fixtures for the GUI Recorder tests.

The integration is exercised against a real Home Assistant core instance
(pytest-homeassistant-custom-component). The sidebar panel registration is the
only piece left out: it needs the compiled frontend, which adds nothing to what
these tests check.
"""
from __future__ import annotations

from pathlib import Path
import sqlite3

from unittest.mock import patch

import pytest

from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component

from custom_components.gui_recorder import db_stats
from custom_components.gui_recorder.const import DOMAIN
from custom_components.gui_recorder.storage import async_load_data
from custom_components.gui_recorder.websocket_api import async_setup_websocket_api
from custom_components.gui_recorder.yaml_writer import async_write_yaml


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations):
    """Let Home Assistant load integrations from custom_components/."""
    return


class _StubRecorder:
    """Just enough of the recorder for db_stats: an engine on the config dir's SQLite file."""

    def __init__(self, hass: HomeAssistant) -> None:
        from sqlalchemy import create_engine

        path = Path(hass.config.path("home-assistant_v2.db"))
        self.db_url = f"sqlite:///{path}"
        self.engine = create_engine(self.db_url)
        self.async_add_executor_job = hass.async_add_executor_job


@pytest.fixture(autouse=True)
def stub_recorder_when_not_running(hass: HomeAssistant):
    """Most tests build their own states DB with create_states_db and run no recorder.

    db_stats reads through the recorder's engine, so hand it one on that file; tests
    that start the real recorder (test_end_to_end) keep getting the real instance.
    """
    real_get_instance = db_stats._get_recorder_instance
    stubs: list[_StubRecorder] = []

    def get_instance(hass_: HomeAssistant):
        instance = real_get_instance(hass_)
        if instance is not None:
            return instance
        stubs.append(_StubRecorder(hass_))
        return stubs[-1]

    with patch.object(db_stats, "_get_recorder_instance", new=get_instance):
        yield
    for stub in stubs:
        stub.engine.dispose()


@pytest.fixture
def config_dir(hass: HomeAssistant, tmp_path: Path) -> Path:
    """Point the Home Assistant config directory at an empty temp folder."""
    hass.config.config_dir = str(tmp_path)
    return tmp_path


def create_states_db(path: Path, counts: dict[str, int]) -> None:
    """Create a minimal recorder-shaped SQLite database with the given row counts."""
    conn = sqlite3.connect(path)
    try:
        conn.execute("CREATE TABLE states_meta (metadata_id INTEGER PRIMARY KEY, entity_id TEXT)")
        conn.execute("CREATE TABLE states (state_id INTEGER PRIMARY KEY, metadata_id INTEGER)")
        for index, (entity_id, count) in enumerate(sorted(counts.items()), start=1):
            conn.execute("INSERT INTO states_meta VALUES (?, ?)", (index, entity_id))
            conn.executemany("INSERT INTO states (metadata_id) VALUES (?)", [(index,)] * count)
        conn.commit()
    finally:
        conn.close()


@pytest.fixture
async def gui_recorder(hass: HomeAssistant, config_dir: Path) -> dict:
    """Initialise GUI Recorder storage, YAML and websocket API (no panel)."""
    assert await async_setup_component(hass, "websocket_api", {})
    hass.data.setdefault(DOMAIN, {})
    await async_load_data(hass)
    await async_write_yaml(hass)
    await async_setup_websocket_api(hass)
    return hass.data[DOMAIN]


@pytest.fixture
async def ws(hass: HomeAssistant, gui_recorder, hass_ws_client):
    """Authenticated admin websocket client with a call() helper returning the result."""
    client = await hass_ws_client(hass)
    counter = {"id": 0}

    async def call(msg_type: str, **payload):
        counter["id"] += 1
        await client.send_json({"id": counter["id"], "type": f"gui_recorder/{msg_type}", **payload})
        response = await client.receive_json()
        assert response["success"], response
        return response["result"]

    client.call = call
    return client


def read_generated_yaml(config_dir: Path) -> str:
    return (config_dir / "gui_recorder.yaml").read_text(encoding="utf-8")
