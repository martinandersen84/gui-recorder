"""Where unused data may still be needed: energy dashboard and dashboards."""

from __future__ import annotations

from collections.abc import Iterable
import logging
from pathlib import Path
import re
from typing import Any

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_registry as er

_LOGGER = logging.getLogger(__name__)

# Config entries in these states may have entities that are missing right now.
_FAILING_STATES = (
    ConfigEntryState.SETUP_ERROR,
    ConfigEntryState.SETUP_RETRY,
    ConfigEntryState.MIGRATION_ERROR,
    ConfigEntryState.FAILED_UNLOAD,
)


def existing_entity_ids(hass: HomeAssistant) -> set[str]:
    """Every entity id Home Assistant knows: current states and the entity registry."""
    return set(hass.states.async_entity_ids()) | set(er.async_get(hass).entities.keys())


def failing_integrations(hass: HomeAssistant) -> list[str]:
    """Titles of integrations that did not load; their entities may be missing."""
    return sorted(
        entry.title or entry.domain
        for entry in hass.config_entries.async_entries()
        if entry.disabled_by is None and entry.state in _FAILING_STATES
    )


def _statistic_ids(value: Any, found: set[str]) -> None:
    """Collect every value of keys starting with "stat_" (stat_energy_from, stat_cost, ...)."""
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str) and key.startswith("stat_") and isinstance(item, str):
                found.add(item)
            else:
                _statistic_ids(item, found)
    elif isinstance(value, list):
        for item in value:
            _statistic_ids(item, found)


async def energy_statistic_ids(hass: HomeAssistant) -> set[str]:
    """Statistic ids the energy dashboard uses (grid, solar, gas, water, devices)."""
    if "energy" not in hass.config.components:
        return set()
    try:
        from homeassistant.components.energy.data import async_get_manager  # noqa: PLC0415

        manager = await async_get_manager(hass)
    except Exception:  # noqa: BLE001 - optional information
        _LOGGER.debug("Energy preferences not available", exc_info=True)
        return set()
    found: set[str] = set()
    _statistic_ids(manager.data or {}, found)
    return found


def _dashboard_texts(config_dir: str) -> list[str]:
    """Raw text of all dashboards (storage mode and the YAML dashboard)."""
    storage = Path(config_dir) / ".storage"
    files = list(storage.glob("lovelace*")) + [Path(config_dir) / "ui-lovelace.yaml"]
    texts = []
    for path in files:
        try:
            texts.append(path.read_text(encoding="utf-8", errors="ignore"))
        except OSError:
            continue
    return texts


async def dashboard_entity_ids(hass: HomeAssistant, candidates: Iterable[str]) -> set[str]:
    """Which of these entity ids are named in a dashboard."""
    texts = await hass.async_add_executor_job(_dashboard_texts, hass.config.config_dir)
    found = set()
    for entity_id in candidates:
        # Whole id only: sensor.power must not match sensor.power_2.
        pattern = re.compile(re.escape(entity_id) + r"(?![a-z0-9_])")
        if any(pattern.search(text) for text in texts):
            found.add(entity_id)
    return found
