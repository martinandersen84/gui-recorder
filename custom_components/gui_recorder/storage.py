from __future__ import annotations

import copy

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DEFAULT_STORAGE, DOMAIN, STORAGE_KEY, STORAGE_VERSION

_ENTITY_LIST_KEYS = ("excluded_entities", "rescued_entities")


def _normalize_entity_list(values) -> list[str]:
    normalized: list[str] = []
    seen: set[str] = set()
    for value in values or []:
        entity_id = str(value).strip()
        if not entity_id or entity_id in seen:
            continue
        seen.add(entity_id)
        normalized.append(entity_id)
    return sorted(normalized)


def _normalize_entity_lists(data: dict) -> dict:
    for key in _ENTITY_LIST_KEYS:
        data[key] = _normalize_entity_list(data.get(key))
    return data


def _apply_defaults(data: dict) -> dict:
    for key, value in DEFAULT_STORAGE.items():
        if key not in data:
            # Deep copy: nested defaults ("stats") must never be shared with the constant.
            data[key] = copy.deepcopy(value)
    return _normalize_entity_lists(data)


def get_store(hass: HomeAssistant) -> Store:
    return Store(hass, STORAGE_VERSION, STORAGE_KEY)


async def async_load_data(hass: HomeAssistant) -> dict:
    """Return the stored data, reading the store only the first time.

    The dict kept in hass.data[DOMAIN]["data"] is the single source of truth from
    then on: it is only ever changed in place and every save is written through,
    so a reference held across an await (a database analysis, a purge with
    repack) always sees the latest changes instead of a stale snapshot.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    data = domain_data.get("data")
    if isinstance(data, dict) and "store" in domain_data:
        return data

    store = get_store(hass)
    stored = await store.async_load()
    data = _apply_defaults(dict(stored) if stored is not None else {})
    domain_data["store"] = store
    domain_data["data"] = data
    if stored is None:
        await store.async_save(copy.deepcopy(data))
    return data


async def async_save_data(hass: HomeAssistant, data: dict) -> None:
    """Normalise the in-memory data in place and write it to the store.

    `data` is normally the in-memory dict itself; any other dict replaces its
    content, but never the object.
    """
    store: Store = hass.data[DOMAIN]["store"]
    current = hass.data[DOMAIN].get("data")
    if not isinstance(current, dict):
        current = hass.data[DOMAIN]["data"] = {}
    if data is not current:
        replacement = dict(data)
        current.clear()
        current.update(replacement)
    _apply_defaults(current)
    # A snapshot, so changes made while the store is serialising cannot leak in.
    await store.async_save(copy.deepcopy(current))


async def async_reload_data(hass: HomeAssistant) -> dict:
    """Return the in-memory data (kept for callers that used to re-read the store)."""
    return await async_load_data(hass)
