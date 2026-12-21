"""Keepwise manages the recorder section of configuration.yaml.

Home Assistant reads purge_keep_days only from YAML. On its first start Keepwise
moves the recorder section into its own file and points configuration.yaml to it:

    recorder: !include keepwise_recorder.yaml

From then on Keepwise changes only the purge_keep_days line in that file. All other
recorder options, comments and !secret references stay as they were.

The functions here work on plain text and run in the executor. They never touch
anything outside the recorder section, keep a backup of configuration.yaml, and
leave everything unchanged in cases they do not recognise (packages, flow style,
!include_dir_*).
"""

from __future__ import annotations

from dataclasses import dataclass
import math
from pathlib import Path
import re
import shutil

MANAGED_FILE = "keepwise_recorder.yaml"
BACKUP_SUFFIX = ".keepwise-backup"
INCLUDE_LINE = f"recorder: !include {MANAGED_FILE}"
_HEADER = (
    "# Recorder settings, managed by Keepwise.\n"
    "# Keepwise only changes purge_keep_days; everything else stays as you write it.\n"
)
_RECORDER_LINE = re.compile(r"^recorder:[ \t]*(.*?)[ \t]*$", re.MULTILINE)
_KEEP_DAYS_LINE = re.compile(r"^(\s*)purge_keep_days:\s*[^\n#]*(#.*)?$", re.MULTILINE)


@dataclass
class TakeOver:
    """Result of taking over the recorder section."""

    state: str  # "managed", "taken_over" or "manual"
    reason: str = ""  # why it is "manual"
    source: str = ""  # where the settings came from: "inline", "<file>", "none"


def _block_end(lines: list[str], start: int) -> int:
    """Index after the indented block that belongs to the key on line start."""
    end = start + 1
    last_content = start
    while end < len(lines):
        line = lines[end]
        if line.strip() == "" or line.lstrip().startswith("#") and line[:1] in (" ", "\t"):
            end += 1
            continue
        if line[:1] in (" ", "\t"):
            last_content = end
            end += 1
            continue
        break
    return last_content + 1


def _dedent(lines: list[str]) -> str:
    content = [line for line in lines if line.strip()]
    indent = min((len(line) - len(line.lstrip()) for line in content), default=0)
    return "\n".join(line[indent:] if line.strip() else "" for line in lines).strip("\n") + "\n"


def is_managed(config_dir: str) -> bool:
    config = Path(config_dir) / "configuration.yaml"
    try:
        text = config.read_text(encoding="utf-8")
    except OSError:
        return False
    match = _RECORDER_LINE.search(text)
    return bool(match) and match.group(1) == f"!include {MANAGED_FILE}" and (Path(config_dir) / MANAGED_FILE).exists()


def take_over(config_dir: str, keep_days: float | None) -> TakeOver:
    """Move the recorder section into keepwise_recorder.yaml (once).

    keep_days is the value the recorder runs with now; it is written into the
    new file when configuration.yaml has no recorder section yet.
    """
    root = Path(config_dir)
    config = root / "configuration.yaml"
    managed = root / MANAGED_FILE
    if is_managed(config_dir):
        return TakeOver("managed")
    try:
        text = config.read_text(encoding="utf-8")
    except OSError as err:
        return TakeOver("manual", f"cannot read configuration.yaml: {err}")
    if managed.exists():
        return TakeOver("manual", f"{MANAGED_FILE} exists but configuration.yaml does not include it")
    # [ \t] and not \s: \s also matches line breaks, so a top-level "recorder:" after an
    # empty line would look like one inside a package.
    if re.search(r"^[ \t]*packages:", text, re.MULTILINE) and re.search(r"^[ \t]+recorder:", text, re.MULTILINE):
        return TakeOver("manual", "the recorder may be set in a package")

    matches = list(_RECORDER_LINE.finditer(text))
    if len(matches) > 1:
        return TakeOver("manual", "configuration.yaml has more than one recorder section")
    lines = text.split("\n")
    if not matches:
        content = f"purge_keep_days: {math.ceil(keep_days or 10)}\n"
        new_text = text.rstrip("\n") + f"\n\n{INCLUDE_LINE}\n"
        source = "none"
    else:
        value = matches[0].group(1)
        start = text[: matches[0].start()].count("\n")
        if value.startswith("!include ") and " " not in value[len("!include ") :].strip():
            included = root / value[len("!include ") :].strip()
            try:
                content = included.read_text(encoding="utf-8")
            except OSError as err:
                return TakeOver("manual", f"cannot read {included.name}: {err}")
            end = start + 1
            source = included.name
        elif value == "" or value.startswith("#"):
            end = _block_end(lines, start)
            content = _dedent(lines[start + 1 : end])
            source = "inline"
        else:
            return TakeOver("manual", f"unsupported recorder setting: recorder: {value}")
        if content.strip() in ("", "{}"):
            content = f"purge_keep_days: {math.ceil(keep_days or 10)}\n"
        new_text = "\n".join([*lines[:start], INCLUDE_LINE, *lines[end:]])

    backup = root / ("configuration.yaml" + BACKUP_SUFFIX)
    if not backup.exists():
        shutil.copy2(config, backup)
    managed.write_text(_HEADER + content, encoding="utf-8")
    config.write_text(new_text, encoding="utf-8")
    return TakeOver("taken_over", source=source)


def undo_take_over(config_dir: str) -> None:
    """Put configuration.yaml back as it was and remove the managed file."""
    root = Path(config_dir)
    backup = root / ("configuration.yaml" + BACKUP_SUFFIX)
    if backup.exists():
        shutil.copy2(backup, root / "configuration.yaml")
    (root / MANAGED_FILE).unlink(missing_ok=True)


def release(config_dir: str) -> bool:
    """Put the recorder section back into configuration.yaml (when Keepwise is removed).

    The include line is replaced with the managed file's content, so later changes to
    configuration.yaml stay. Returns True if something changed.
    """
    root = Path(config_dir)
    config = root / "configuration.yaml"
    managed = root / MANAGED_FILE
    if not config.exists() or not managed.exists():
        return False
    text = config.read_text(encoding="utf-8")
    lines = text.split("\n")
    at = next((i for i, line in enumerate(lines) if line.strip() == INCLUDE_LINE), None)
    if at is None:
        return False
    body = [
        line for line in managed.read_text(encoding="utf-8").split("\n")
        if line.strip() and not line.startswith("# Recorder settings, managed by Keepwise")
        and not line.startswith("# Keepwise only changes purge_keep_days")
    ]
    block = ["recorder:", *(f"  {line}" for line in body)] if body else ["recorder:"]
    config.write_text("\n".join([*lines[:at], *block, *lines[at + 1 :]]), encoding="utf-8")
    managed.unlink(missing_ok=True)
    return True


def required_keep_days(raw_days: list[float]) -> int:
    """purge_keep_days that keeps every raw duration: the longest one, whole days."""
    return max(1, math.ceil(max(raw_days, default=10) - 1e-9))


def write_keep_days(config_dir: str, days: int) -> bool:
    """Set purge_keep_days in the managed file. Returns True if the file changed."""
    managed = Path(config_dir) / MANAGED_FILE
    text = managed.read_text(encoding="utf-8")
    match = _KEEP_DAYS_LINE.search(text)
    if match:
        comment = f"  {match.group(2)}" if match.group(2) else ""
        new_text = text[: match.start()] + f"{match.group(1)}purge_keep_days: {days}{comment}" + text[match.end() :]
    else:
        lines = text.split("\n")
        at = next((i for i, line in enumerate(lines) if line.strip() and not line.startswith("#")), len(lines))
        new_text = "\n".join([*lines[:at], f"purge_keep_days: {days}", *lines[at:]])
    if new_text == text:
        return False
    managed.write_text(new_text, encoding="utf-8")
    return True
