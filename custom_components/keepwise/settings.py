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
        vol.Optional("shrink", default=True): bool,
        # Create a Home Assistant backup before a cleanup started in the panel.
        vol.Optional("backup_first", default=True): bool,
        vol.Optional("leftover", default=dict): vol.Schema(
            {
                # No rule picks anything: orphaned data is picked by hand only.
                vol.Optional("pick_none", default=False): bool,
                vol.Optional("keep_recent", default=False): bool,
                vol.Optional("keep_dashboard", default=False): bool,
                # Leftover entities someone chose to keep: not picked again next time.
                vol.Optional("kept", default=list): vol.All([str], vol.Length(max=20000)),
            }
        ),
        vol.Optional("exceptions", default=list): vol.All(
            [_EXCEPTION], vol.Length(max=5000)
        ),
    }
)


def default_settings() -> dict:
    """Home Assistant's defaults: 10 days of raw values, long-term values forever."""
    return validate_settings({"raw_days": 10.0, "long_term_days": 0.0})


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


# ----- Which duration applies to an entity (same rules as the panel's model.js) -----


def _longer(a: float, b: float) -> float:
    """Long-term 0 means forever, which is longer than any number of days."""
    return 0.0 if a == 0 or b == 0 else max(a, b)


def effective(entity_id: str, field: str, settings: dict, groups: dict) -> float:
    """Duration for one entity: its own exception, then device, area, label, global.

    groups is {"device": id | None, "area": id | None, "labels": [ids]} for the entity.
    Of several labels, the longest duration wins.
    """
    index = settings.get("_index")
    if index is None:
        index = {(e["kind"], e["id"]): e for e in settings.get("exceptions", [])}
    for kind, key in (("entity", entity_id), ("device", groups.get("device")), ("area", groups.get("area"))):
        exc = index.get((kind, key)) if key else None
        if exc and exc.get(field) is not None:
            return float(exc[field])
    from_label = None
    for label in groups.get("labels", ()):
        exc = index.get(("label", label))
        if exc and exc.get(field) is not None:
            value = float(exc[field])
            from_label = value if from_label is None else _longer(from_label, value)
    if from_label is not None:
        return from_label
    return float(settings[field])


def longest_raw_days(settings: dict) -> float:
    """The longest raw duration anywhere: global or any exception."""
    values = [settings["raw_days"]] + [e["raw_days"] for e in settings.get("exceptions", []) if e.get("raw_days")]
    return max(values)
