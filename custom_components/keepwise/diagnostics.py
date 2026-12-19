"""Diagnostics download for bug reports: settings and numbers, no entity lists."""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant

from . import KeepwiseConfigEntry, recorder_access

# Lists that name every entity; left out to keep the file small and private.
_LEFT_OUT = ("entities", "unused", "largest")


async def async_get_config_entry_diagnostics(hass: HomeAssistant, entry: KeepwiseConfigEntry) -> dict[str, Any]:
    data = entry.runtime_data
    analysis = data.analysis or {}
    summary = {key: value for key, value in analysis.items() if key not in _LEFT_OUT}
    summary["unused_count"] = len(analysis.get("unused", []))
    summary["entities_count"] = len(analysis.get("entities", {}))
    settings = dict(data.settings)
    settings["exceptions"] = len(settings.get("exceptions", []))
    return {
        "version": data.version,
        "home_assistant": {"state": str(hass.state), "language": hass.config.language},
        "recorder": {k: v for k, v in recorder_access.settings(hass).items() if k != "db_path"},
        "running": data.running,
        "step": data.step,
        "error": data.error,
        "settings": settings,
        "settings_saved": data.settings_saved,
        "analysis": summary,
    }
