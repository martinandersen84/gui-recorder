from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
import re
from typing import Any

import yaml

from homeassistant.core import HomeAssistant

from .const import DOMAIN
from .db_stats import display_db_url
from .file_util import write_text_atomic
from .yaml_writer import YAML_TAG_REFERENCE


@dataclass
class BlockInfo:
    start: int
    end: int
    key: str
    line: str
    lines: list[str]

    @property
    def text(self) -> str:
        return "\n".join(self.lines) + "\n"


def _config_path(hass: HomeAssistant) -> Path:
    return Path(hass.config.path("configuration.yaml"))


def _make_backup(path: Path) -> str:
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup = path.with_name(f"{path.name}.gui_recorder_backup_{stamp}")
    write_text_atomic(backup, path.read_text(encoding="utf-8"))
    return str(backup)


def _read_lines(path: Path) -> list[str]:
    if not path.exists():
        return []
    return path.read_text(encoding="utf-8").splitlines()


def _find_top_level_block(lines: list[str], key: str) -> BlockInfo | None:
    start = None
    for idx, line in enumerate(lines):
        stripped = line.lstrip()
        if line.startswith((" ", "\t")):
            continue
        if stripped.startswith("#"):
            continue
        if re.match(rf"^{re.escape(key)}\s*:", stripped):
            start = idx
            break

    if start is None:
        return None

    end = len(lines)
    for idx in range(start + 1, len(lines)):
        line = lines[idx]
        stripped = line.strip()
        if not stripped:
            continue
        if line.startswith((" ", "\t")):
            continue
        if line.lstrip().startswith("#"):
            continue
        end = idx
        break

    return BlockInfo(start=start, end=end, key=key, line=lines[start], lines=lines[start:end])


def _normalize_include_target(value: str | None) -> str:
    if value is None:
        return ""
    target = str(value).strip().strip('"\'')
    target = target.replace("\\", "/")
    while target.startswith("./"):
        target = target[2:]
    return target.strip()


def _extract_include_target(line: str) -> str | None:
    match = re.match(r"^recorder\s*:\s*!include\s+(.+?)\s*$", line.strip())
    if not match:
        return None
    return _normalize_include_target(match.group(1))


def _is_gui_recorder_include_target(value: str | None) -> bool:
    return _normalize_include_target(value) == "gui_recorder.yaml"


def _detect_active_gui_recorder_include(lines: list[str]) -> bool:
    for line in lines:
        if line.startswith((" ", "\t")):
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if _is_gui_recorder_include_target(_extract_include_target(stripped)):
            return True
    return False


class _UnsupportedYamlTag:
    """A tagged YAML value (!secret, !include, !env_var, ...), left unresolved on purpose."""

    __slots__ = ("tag", "value")

    def __init__(self, tag: str, value: str | None = None) -> None:
        self.tag = tag
        self.value = value  # the scalar text after the tag; None on a tagged list/mapping


class _LegacyYamlLoader(yaml.SafeLoader):
    """SafeLoader that marks tagged values instead of failing on them or resolving them."""


_LegacyYamlLoader.add_multi_constructor(
    None,
    lambda _loader, _suffix, node: _UnsupportedYamlTag(
        node.tag, node.value if isinstance(node, yaml.ScalarNode) else None
    ),
)

# Tags the recorder's db_url may keep as a reference: Home Assistant resolves them
# when it loads the generated file, so the credentials never pass through here.
_DB_URL_REFERENCE_TAGS = ("!secret", "!env_var")


def _db_url_reference(value: Any) -> str | None:
    """'!secret recorder_db_url' for a db_url given as a secret/env_var reference, else None."""
    if not isinstance(value, _UnsupportedYamlTag) or value.tag not in _DB_URL_REFERENCE_TAGS:
        return None
    reference = f"{value.tag} {value.value or ''}".strip()
    # Only what the writer can emit verbatim (see YAML_TAG_REFERENCE).
    return reference if YAML_TAG_REFERENCE.match(reference) else None

_IMPORT_FIX_HINT = "Correct the recorder configuration, then import again."


def _find_unsupported_tags(value: Any, path: str = "", _seen: set[int] | None = None) -> list[str]:
    """Describe every tagged value in a parsed config, e.g. 'exclude.entities[1]: !secret'."""
    if isinstance(value, _UnsupportedYamlTag):
        return [f"{path}: {value.tag}" if path else value.tag]
    if not isinstance(value, (dict, list, tuple, set)):
        return []
    # YAML aliases can share (or even nest) a container: visit each one once.
    seen = set() if _seen is None else _seen
    if id(value) in seen:
        return []
    seen.add(id(value))
    found: list[str] = []
    if isinstance(value, dict):
        for key, item in value.items():
            found.extend(_find_unsupported_tags(key, path, seen))
            label = key.tag if isinstance(key, _UnsupportedYamlTag) else str(key)
            found.extend(_find_unsupported_tags(item, f"{path}.{label}" if path else label, seen))
    else:
        for index, item in enumerate(value):
            found.extend(_find_unsupported_tags(item, f"{path}[{index}]", seen))
    return found


def _parse_yaml_text(text: str, line_offset: int = 0) -> tuple[Any, str | None]:
    """Parse legacy recorder YAML without resolving Home Assistant tags.

    Returns (document, None) - tagged values such as !secret or !include come back
    as _UnsupportedYamlTag markers - or (None, reason) if the text is not valid YAML.
    An unreadable config must never be mistaken for an empty one. line_offset is
    added to reported line numbers, for a block cut out of a larger file.
    """
    try:
        return yaml.load(text, Loader=_LegacyYamlLoader), None  # noqa: S506 - SafeLoader subclass
    except yaml.MarkedYAMLError as err:
        mark = err.problem_mark or err.context_mark
        where = f"line {mark.line + 1 + line_offset}: " if mark else ""
        problem = err.problem or err.context or "syntax error"
        return None, f"it is not valid YAML ({where}{problem}). {_IMPORT_FIX_HINT}"
    except Exception as err:  # noqa: BLE001
        return None, f"it is not valid YAML ({err}). {_IMPORT_FIX_HINT}"


def _check_recorder_config(value: Any) -> tuple[dict[str, Any] | None, str | None]:
    """Return (config, None) if a parsed recorder config can be carried over, else (None, reason)."""
    if value is None:
        # An empty "recorder:" block or file is valid: the recorder runs on defaults.
        return {}, None

    if isinstance(value, dict) and (reference := _db_url_reference(value.get("db_url"))):
        # Carried over unresolved, e.g. 'db_url: !secret recorder_db_url', which is how
        # most MariaDB/PostgreSQL setups keep the password out of configuration.yaml.
        value = {**value, "db_url": reference}

    tags = _find_unsupported_tags(value)
    if tags:
        listed = ", ".join(tags[:5]) + (f" and {len(tags) - 5} more" if len(tags) > 5 else "")
        return None, (
            f"it uses YAML tags that GUI Recorder cannot carry over and does not resolve ({listed}). "
            "Replace each tagged value with a literal value in your recorder configuration, then import again."
        )

    if not isinstance(value, dict):
        return None, f"it must be a mapping of recorder options, not a {type(value).__name__}. {_IMPORT_FIX_HINT}"

    config = dict(value)
    for section in ("exclude", "include"):
        filters = config.get(section)
        if filters is None:
            continue
        if not isinstance(filters, dict):
            return None, f"'{section}' must be a mapping. {_IMPORT_FIX_HINT}"
        filters = config[section] = dict(filters)
        for key in ("entities", "domains", "entity_globs", "event_types"):
            items = filters.get(key)
            if items is None:
                continue
            if isinstance(items, str):
                # Home Assistant accepts a single value in place of a list (and a
                # comma-separated string for entities); carry it over as a list.
                parts = items.split(",") if key == "entities" else [items]
                items = filters[key] = [part.strip() for part in parts if part.strip()]
            if not isinstance(items, list) or not all(isinstance(item, str) for item in items):
                return None, f"'{section}.{key}' must be a list of strings. {_IMPORT_FIX_HINT}"

    return config, None


def _load_recorder_file(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    """Read a recorder config file; returns (config, None) or (None, reason)."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as err:
        return None, f"the file could not be read ({err}). {_IMPORT_FIX_HINT}"
    loaded, reason = _parse_yaml_text(text)
    if reason:
        return None, reason
    return _check_recorder_config(loaded)


def _extract_summary_from_recorder_config(recorder_cfg: dict[str, Any] | None) -> dict[str, Any]:
    recorder_cfg = recorder_cfg or {}
    exclude = recorder_cfg.get("exclude") or {}
    include = recorder_cfg.get("include") or {}
    return {
        "auto_purge": recorder_cfg.get("auto_purge"),
        "auto_repack": recorder_cfg.get("auto_repack"),
        "purge_keep_days": recorder_cfg.get("purge_keep_days"),
        "commit_interval": recorder_cfg.get("commit_interval"),
        "db_url": display_db_url(recorder_cfg.get("db_url")),
        "exclude_entities_count": len(exclude.get("entities") or []),
        "exclude_domains_count": len(exclude.get("domains") or []),
        "exclude_globs_count": len(exclude.get("entity_globs") or []),
        "exclude_event_types_count": len(exclude.get("event_types") or []),
        "include_entities_count": len(include.get("entities") or []),
        "include_domains_count": len(include.get("domains") or []),
        "include_globs_count": len(include.get("entity_globs") or []),
        "supported_import": {
            "auto_purge": recorder_cfg.get("auto_purge"),
            "auto_repack": recorder_cfg.get("auto_repack"),
            "purge_keep_days": recorder_cfg.get("purge_keep_days"),
            "commit_interval": recorder_cfg.get("commit_interval"),
            "db_url": recorder_cfg.get("db_url"),
            "excluded_entities": list(exclude.get("entities") or []),
        },
        # Filters GUI Recorder doesn't manage per-entity but can still carry over
        # verbatim into the manual exclusions block (exclude/include entities are
        # explicitly excluded - those stay exclusive to the entity toggles).
        "unsupported_filters": {
            "exclude": {
                key: list(exclude.get(key) or [])
                for key in ("domains", "entity_globs", "event_types")
                if exclude.get(key)
            },
            "include": {
                key: list(include.get(key) or [])
                for key in ("domains", "entity_globs")
                if include.get(key)
            },
        },
    }


def _detect_sync_status(hass: HomeAssistant) -> dict[str, Any]:
    config_path = _config_path(hass)
    lines = _read_lines(config_path)
    recorder_block = _find_top_level_block(lines, "recorder")

    gui_include_active = _detect_active_gui_recorder_include(lines)

    legacy_source_path: str | None = None
    legacy_source_type: str | None = None
    legacy_config: dict[str, Any] | None = None
    legacy_active = False
    # Why the legacy config cannot be imported (None when it can). Kept apart from
    # legacy_config so "unreadable" is never treated as "empty".
    legacy_problem: str | None = None

    if recorder_block:
        stripped = recorder_block.line.strip()
        include_target = _extract_include_target(stripped)
        if include_target is not None:
            if not _is_gui_recorder_include_target(include_target):
                legacy_active = True
                legacy_source_type = "include"
                legacy_source_path = include_target
                included_path = Path(hass.config.path(include_target))
                if included_path.exists():
                    legacy_config, legacy_problem = _load_recorder_file(included_path)
                else:
                    legacy_problem = (
                        "configuration.yaml includes it, but the file does not exist. Restore the file or "
                        "correct the recorder: line in configuration.yaml, then import again."
                    )
        else:
            legacy_active = True
            legacy_source_type = "inline"
            legacy_source_path = str(config_path)
            loaded, legacy_problem = _parse_yaml_text(recorder_block.text, recorder_block.start)
            if legacy_problem is None:
                if isinstance(loaded, dict) and "recorder" in loaded:
                    loaded = loaded.get("recorder")
                legacy_config, legacy_problem = _check_recorder_config(loaded)

    recorder_yaml_path = Path(hass.config.path("recorder.yaml"))
    recorder_yaml_exists = recorder_yaml_path.exists()
    if recorder_yaml_exists and not legacy_source_type and not gui_include_active:
        legacy_source_type = "recorder_yaml"
        legacy_source_path = str(recorder_yaml_path)
        legacy_config, legacy_problem = _load_recorder_file(recorder_yaml_path)
        if legacy_problem:
            legacy_problem += " If this file is no longer used, rename or remove it instead."

    legacy_parse_error: str | None = None
    if legacy_problem:
        legacy_config = None
        legacy_parse_error = (
            f"The recorder configuration in {legacy_source_path} cannot be imported: {legacy_problem}"
        )

    summary = _extract_summary_from_recorder_config(legacy_config)

    return {
        "config_path": str(config_path),
        "gui_include_active": gui_include_active,
        "gui_ready": gui_include_active and not legacy_active,
        "legacy_active": legacy_active,
        "legacy_detected": bool(legacy_source_type),
        "legacy_source_type": legacy_source_type,
        "legacy_source_path": legacy_source_path,
        "legacy_summary": summary,
        "legacy_parse_error": legacy_parse_error,
        "legacy_message": legacy_parse_error,
        "legacy_block_present": recorder_block is not None,
        "recorder_yaml_exists": recorder_yaml_exists,
    }


async def async_detect_sync_status(hass: HomeAssistant) -> dict[str, Any]:
    status = await hass.async_add_executor_job(_detect_sync_status, hass)
    # This status goes to the browser; the import reads the raw db_url server-side.
    supported = status["legacy_summary"]["supported_import"]
    supported["db_url"] = display_db_url(supported.get("db_url"))
    data = hass.data.get(DOMAIN, {}).get("data", {})
    status["legacy_imported_at"] = data.get("legacy_imported_at")
    return status


def _comment_block(lines: list[str], block: BlockInfo) -> list[str]:
    new_lines = list(lines)
    for idx in range(block.start, block.end):
        line = new_lines[idx]
        if not line.strip():
            continue
        if line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        new_lines[idx] = (" " * indent) + "# " + line[indent:]
    return new_lines


def _disable_legacy_sync(hass: HomeAssistant) -> dict[str, Any]:
    config_path = _config_path(hass)
    lines = _read_lines(config_path)
    recorder_block = _find_top_level_block(lines, "recorder")
    if not recorder_block:
        return {"ok": False, "error": "No active recorder: block was found in configuration.yaml."}

    stripped = recorder_block.line.strip()
    include_target = _extract_include_target(stripped)
    if _is_gui_recorder_include_target(include_target):
        return {"ok": False, "error": "The active recorder config already points to gui_recorder.yaml."}

    try:
        backup = _make_backup(config_path)
        updated = _comment_block(lines, recorder_block)
        write_text_atomic(config_path, "\n".join(updated) + "\n")
    except OSError as err:
        # configuration.yaml is unchanged and still points at the include, so
        # the include must stay where it is.
        return {"ok": False, "error": f"Could not update configuration.yaml (the file was left as it was): {err}"}

    renamed_include: str | None = None
    warning: dict[str, str] = {}
    if include_target:
        included_path = Path(hass.config.path(include_target))
        if included_path.exists():
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            disabled_path = included_path.with_name(
                f"{included_path.name}.gui_recorder_disabled_{stamp}"
            )
            try:
                included_path.rename(disabled_path)
                renamed_include = str(disabled_path)
            except OSError as err:
                # The legacy config is already disabled in configuration.yaml;
                # the file it used to include just keeps its name.
                warning = {"warning": f"Could not rename {include_target}: {err}"}

    return {
        "ok": True,
        "backup_path": backup,
        "changed_file": str(config_path),
        "renamed_include": renamed_include,
        **warning,
    }


async def async_disable_legacy(hass: HomeAssistant) -> dict[str, Any]:
    return await hass.async_add_executor_job(_disable_legacy_sync, hass)


def _ensure_gui_sync(hass: HomeAssistant) -> dict[str, Any]:
    config_path = _config_path(hass)
    lines = _read_lines(config_path)
    recorder_block = _find_top_level_block(lines, "recorder")

    if recorder_block:
        stripped = recorder_block.line.strip()
        include_target = _extract_include_target(stripped)
        if not _is_gui_recorder_include_target(include_target):
            return {
                "ok": False,
                "error": "Another active recorder configuration is still enabled. Disable it before enabling gui_recorder.yaml.",
            }

    gui_include_active = _detect_active_gui_recorder_include(lines)

    updated = list(lines)
    if not gui_include_active:
        if updated and updated[-1].strip():
            updated.append("")
        updated.append("recorder: !include gui_recorder.yaml")

    try:
        backup = _make_backup(config_path)
        write_text_atomic(config_path, "\n".join(updated) + "\n")
    except OSError as err:
        return {"ok": False, "error": f"Could not update configuration.yaml (the file was left as it was): {err}"}
    return {"ok": True, "backup_path": backup, "changed_file": str(config_path)}


async def async_ensure_gui_enabled(hass: HomeAssistant) -> dict[str, Any]:
    return await hass.async_add_executor_job(_ensure_gui_sync, hass)


def _import_legacy_sync(hass: HomeAssistant) -> dict[str, Any]:
    status = _detect_sync_status(hass)
    if not status.get("legacy_detected"):
        return {"ok": False, "error": "No legacy recorder configuration was detected to import."}

    # Fail closed: a config that could not be read safely is not an empty one.
    # Importing it would wipe the stored exclusions and unblock steps 2/3, which
    # then drop the user's db_url, retention and filters.
    if status.get("legacy_parse_error"):
        return {
            "ok": False,
            "error": status["legacy_parse_error"],
            "source": status.get("legacy_source_path"),
        }

    summary = status.get("legacy_summary") or {}
    supported = summary.get("supported_import") or {}
    unsupported_filters = summary.get("unsupported_filters") or {}

    updates: dict[str, Any] = {
        "excluded_entities": sorted(set(supported.get("excluded_entities") or [])),
        "legacy_imported_at": datetime.now().isoformat(timespec="seconds"),
    }
    for key in ("purge_keep_days", "commit_interval"):
        value = supported.get(key)
        if value is not None:
            try:
                updates[key] = int(value)
            except (TypeError, ValueError):
                pass
    for key in ("auto_purge", "auto_repack"):
        value = supported.get(key)
        if value is not None:
            updates[key] = bool(value)

    # Preserve a custom db_url (a SQLite database moved to /share, or a
    # MariaDB/PostgreSQL server). The recorder only reads db_url from its own
    # config, so dropping it on migration made HA silently start a fresh empty
    # SQLite DB at the default path.
    db_url = supported.get("db_url")
    if isinstance(db_url, str) and db_url.strip():
        updates["db_url"] = db_url.strip()

    # Domain/glob/event_type filters can't be managed per-entity, but unlike
    # entities they can be carried over verbatim as YAML into the manual
    # exclusions block instead of being silently dropped on migration.
    manual_block = {section: keys for section, keys in unsupported_filters.items() if keys}
    manual_yaml = ""
    if manual_block:
        manual_yaml = (
            "# Imported automatically from the legacy recorder configuration.\n"
            "# Review before relying on this - confirm it still matches your setup.\n"
            + yaml.safe_dump(manual_block, sort_keys=True, default_flow_style=False)
        )
    updates["manual_exclusions_yaml"] = manual_yaml

    unsupported = {
        "exclude_domains_count": summary.get("exclude_domains_count", 0),
        "exclude_globs_count": summary.get("exclude_globs_count", 0),
        "exclude_event_types_count": summary.get("exclude_event_types_count", 0),
        "include_entities_count": summary.get("include_entities_count", 0),
        "include_domains_count": summary.get("include_domains_count", 0),
        "include_globs_count": summary.get("include_globs_count", 0),
    }

    return {
        "ok": True,
        "storage_updates": updates,
        "imported": {
            "excluded_entities": len(updates["excluded_entities"]),
            "purge_keep_days": updates.get("purge_keep_days"),
            "auto_purge": updates.get("auto_purge"),
            "auto_repack": updates.get("auto_repack"),
            "commit_interval": updates.get("commit_interval"),
            "manual_exclusions": bool(manual_block),
            "db_url": display_db_url(updates.get("db_url")),
        },
        "unsupported": unsupported,
        "source": status.get("legacy_source_path"),
    }


async def async_import_legacy(hass: HomeAssistant) -> dict[str, Any]:
    result = await hass.async_add_executor_job(_import_legacy_sync, hass)
    if result.get("ok"):
        updates = result.pop("storage_updates", {})
        hass.data[DOMAIN]["data"].update(updates)
    return result
