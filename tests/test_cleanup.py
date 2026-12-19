"""Which entity gets which duration."""

from custom_components.keepwise.cleanup import plan
from custom_components.keepwise.settings import effective, longest_raw_days

SETTINGS = {
    "raw_days": 10,
    "long_term_days": 1095,
    "nightly": True,
    "exceptions": [
        {"kind": "entity", "id": "sensor.cpu", "raw_days": 2},
        {"kind": "device", "id": "nas", "raw_days": 5, "long_term_days": 365},
        {"kind": "area", "id": "garden", "raw_days": 365},
        {"kind": "label", "id": "short", "long_term_days": 30},
        {"kind": "label", "id": "forever", "long_term_days": 0},
    ],
}
GROUPS = {
    "sensor.cpu": {"device": "nas", "area": None, "labels": []},
    "sensor.disk": {"device": "nas", "area": None, "labels": []},
    "sensor.outdoor": {"device": None, "area": "garden", "labels": ["short", "forever"]},
    "sensor.other": {"device": None, "area": None, "labels": ["short"]},
}


def test_effective_order() -> None:
    assert effective("sensor.cpu", "raw_days", SETTINGS, GROUPS["sensor.cpu"]) == 2  # entity wins
    assert effective("sensor.cpu", "long_term_days", SETTINGS, GROUPS["sensor.cpu"]) == 365  # from device
    assert effective("sensor.disk", "raw_days", SETTINGS, GROUPS["sensor.disk"]) == 5
    assert effective("sensor.outdoor", "raw_days", SETTINGS, GROUPS["sensor.outdoor"]) == 365  # area
    # Of several labels the longest wins; 0 is forever.
    assert effective("sensor.outdoor", "long_term_days", SETTINGS, GROUPS["sensor.outdoor"]) == 0
    assert effective("sensor.other", "long_term_days", SETTINGS, GROUPS["sensor.other"]) == 30
    assert effective("sensor.unknown", "raw_days", SETTINGS, {}) == 10


def test_plan() -> None:
    keep = longest_raw_days(SETTINGS)
    assert keep == 365
    raw, long_term = plan([*GROUPS, "sensor.unknown"], SETTINGS, GROUPS, keep)
    assert raw == {2.0: ["sensor.cpu"], 5.0: ["sensor.disk"], 10.0: ["sensor.other", "sensor.unknown"]}
    assert long_term == {365.0: ["sensor.cpu", "sensor.disk"], 30.0: ["sensor.other"], 1095.0: ["sensor.unknown"]}
