"""Tests for the settings schema."""

import pytest
import voluptuous as vol

from custom_components.keepwise.settings import default_settings, validate_settings


def test_defaults_are_valid():
    assert validate_settings(default_settings())["exceptions"] == []


def test_exceptions_deduplicated_and_defaults_filled():
    s = validate_settings(
        {
            "raw_days": 30,
            "long_term_days": 0,
            "exceptions": [
                {"kind": "entity", "id": "sensor.a", "raw_days": 2 / 24},
                {"kind": "entity", "id": "sensor.a", "raw_days": 5},
                {"kind": "device", "id": "abc"},
            ],
        }
    )
    assert s["exceptions"] == [
        {"kind": "entity", "id": "sensor.a", "raw_days": 2 / 24, "long_term_days": None},
        {"kind": "device", "id": "abc", "raw_days": None, "long_term_days": None},
    ]
    assert s["nightly"] is True


@pytest.mark.parametrize(
    "bad",
    [
        {"raw_days": 0, "long_term_days": 0},
        {"raw_days": 10, "long_term_days": -1},
        {"raw_days": 10, "long_term_days": 0, "exceptions": [{"kind": "planet", "id": "x"}]},
    ],
)
def test_invalid(bad):
    with pytest.raises(vol.Invalid):
        validate_settings(bad)
