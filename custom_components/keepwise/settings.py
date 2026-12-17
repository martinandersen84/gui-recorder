"""Keepwise settings: global durations and exceptions.

Durations are stored in days (hours as fractions of a day). None in an
exception means "same as the level above"; 0 for long-term values means forever.
"""

from __future__ import annotations

import voluptuous as vol

SETTINGS_KEY = "keepwise.settings"
SETTINGS_VERSION = 1

KINDS = ("entity", "device", "area", "label")

_DAYS = vol.All(vol.Coerce(float), vol.Range(min=0, max=36500))
_RAW_DAYS = vol.All(vol.Coerce(float), vol.Range(min=1 / 24, max=36500))

_EXCEPTION = vol.Schema(
    {
        vol.Required("kind"): vol.In(KINDS),
        vol.Required("id"): vol.All(str, vol.Length(min=1, max=255)),
        vol.Optional("raw_days", default=None): vol.Any(None, _RAW_DAYS),
        vol.Optional("long_term_days", default=None): vol.Any(None, _DAYS),
    }
)

_SETTINGS = vol.Schema(
    {
        vol.Required("raw_days"): _RAW_DAYS,
        vol.Required("long_term_days"): _DAYS,
        vol.Optional("nightly", default=True): bool,
        vol.Optional("exceptions", default=list): vol.All(
            [_EXCEPTION], vol.Length(max=5000)
        ),
    }
)


def default_settings() -> dict:
    """Home Assistant's defaults: 10 days of raw values, long-term values forever."""
    return {"raw_days": 10.0, "long_term_days": 0.0, "nightly": True, "exceptions": []}


def validate_settings(value: dict) -> dict:
    settings = _SETTINGS(value)
    seen: set[tuple[str, str]] = set()
    unique = []
    for exc in settings["exceptions"]:
        key = (exc["kind"], exc["id"])
        if key not in seen:
            seen.add(key)
            unique.append(exc)
    settings["exceptions"] = unique
    return settings
