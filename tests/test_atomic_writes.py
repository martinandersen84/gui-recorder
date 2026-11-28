"""gui_recorder.yaml and configuration.yaml are replaced atomically.

Home Assistant cannot start without either file, so a write that fails half-way
(crash, power cut, full disk) must leave the previous content in place and the
failure must reach the caller.
"""
from __future__ import annotations

import errno
import os
from pathlib import Path
import shutil
import stat
import tempfile
from unittest.mock import patch

import pytest

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError

from custom_components.gui_recorder.const import DOMAIN
from custom_components.gui_recorder.yaml_writer import async_write_yaml

from .conftest import read_generated_yaml

LEGACY_INLINE = (
    "# Configuración principal — café\n"
    "default_config:\n"
    "\n"
    "recorder:\n"
    "  purge_keep_days: 5\n"
    "  exclude:\n"
    "    entities:\n"
    "      - sensor.noisy\n"
    "\n"
    "logger:\n"
    "  default: info\n"
)

LEGACY_INLINE_DISABLED = (
    "# Configuración principal — café\n"
    "default_config:\n"
    "\n"
    "# recorder:\n"
    "  # purge_keep_days: 5\n"
    "  # exclude:\n"
    "    # entities:\n"
    "      # - sensor.noisy\n"
    "\n"
    "logger:\n"
    "  default: info\n"
)

LEGACY_INCLUDE = "default_config:\nrecorder: !include recorder.yaml\n"

GUI_INCLUDE = "recorder: !include gui_recorder.yaml\n"

_KNOWN_FILES = {"configuration.yaml", "gui_recorder.yaml", "recorder.yaml"}
_KNOWN_MARKERS = (".gui_recorder_backup_", ".gui_recorder_disabled_")


def leftovers(directory: Path) -> list[str]:
    """Entries that are neither config files nor this integration's backups."""
    return sorted(
        entry.name
        for entry in directory.iterdir()
        if entry.name not in _KNOWN_FILES and not any(marker in entry.name for marker in _KNOWN_MARKERS)
    )


def fail_replace_onto(fragment: str):
    """Make os.replace fail (disk full) when the destination name contains fragment."""
    real_replace = os.replace

    def fake_replace(src, dst, *args, **kwargs):
        if fragment in os.path.basename(os.fspath(dst)):
            raise OSError(errno.ENOSPC, "No space left on device")
        return real_replace(src, dst, *args, **kwargs)

    return patch.object(os, "replace", side_effect=fake_replace)


def fail_fsync():
    """Make flushing file content to disk fail, as on a full or broken disk."""
    return patch.object(os, "fsync", side_effect=OSError(errno.ENOSPC, "No space left on device"))


def write_config(config_dir: Path, text: str) -> Path:
    path = config_dir / "configuration.yaml"
    path.write_bytes(text.encode("utf-8"))
    return path


# --- content regression -------------------------------------------------------


async def test_generated_yaml_bytes(hass: HomeAssistant, ws, config_dir: Path) -> None:
    generated = config_dir / "gui_recorder.yaml"
    assert generated.read_bytes() == (
        b"# This file is managed by the GUI Recorder integration.\n"
        b"# Manual edits will be overwritten.\n"
        b"\n"
        b"auto_purge: true\n"
        b"auto_repack: true\n"
        b"purge_keep_days: 10\n"
        b"commit_interval: 5\n"
        b"\n"
        b"exclude: {}\n"
    )

    await ws.call("set_manual_exclusions", yaml_text="exclude:\n  entity_globs:\n    - '*_power'\n")
    await ws.call("set_entities_bulk", entity_ids=["sensor.b", "sensor.a"], recorded=False)
    assert generated.read_bytes() == (
        b"# This file is managed by the GUI Recorder integration.\n"
        b"# Manual edits will be overwritten.\n"
        b"\n"
        b"auto_purge: true\n"
        b"auto_repack: true\n"
        b"purge_keep_days: 10\n"
        b"commit_interval: 5\n"
        b"\n"
        b"exclude:\n"
        b"  entities:\n"
        b"  - sensor.a\n"
        b"  - sensor.b\n"
        b"  entity_globs:\n"
        b"  - '*_power'\n"
    )
    assert leftovers(config_dir) == []


async def test_configuration_yaml_bytes_after_disable_and_enable(hass: HomeAssistant, ws, config_dir: Path) -> None:
    config = write_config(config_dir, LEGACY_INLINE)
    original = config.read_bytes()

    assert (await ws.call("import_legacy"))["ok"] is True

    disabled = await ws.call("disable_legacy")
    assert disabled["ok"] is True
    assert disabled["changed_file"] == str(config)
    assert config.read_bytes() == LEGACY_INLINE_DISABLED.encode("utf-8")
    assert Path(disabled["backup_path"]).read_bytes() == original

    enabled = await ws.call("enable_gui")
    assert enabled["ok"] is True
    assert config.read_bytes() == (LEGACY_INLINE_DISABLED + "\n" + GUI_INCLUDE).encode("utf-8")
    assert Path(enabled["backup_path"]).parent == config_dir

    assert leftovers(config_dir) == []
    assert hass.data[DOMAIN]["data"]["pending_restart"] is True


async def test_enable_gui_is_idempotent(hass: HomeAssistant, ws, config_dir: Path) -> None:
    config = write_config(config_dir, "default_config:\n")
    assert (await ws.call("enable_gui"))["ok"] is True
    assert (await ws.call("enable_gui"))["ok"] is True
    assert config.read_bytes() == ("default_config:\n\n" + GUI_INCLUDE).encode("utf-8")
    assert leftovers(config_dir) == []


def test_helper_writes_what_write_text_writes(tmp_path: Path) -> None:
    from custom_components.gui_recorder.file_util import write_text_atomic

    for index, content in enumerate(("", "a: 1\n", "sin salto final", "# café ñ — 日本\nkey: 'värde'\n", "a\r\nb\n")):
        reference = tmp_path / f"reference_{index}"
        reference.write_text(content, "utf-8")
        target = tmp_path / f"target_{index}"
        write_text_atomic(target, content)
        assert target.read_bytes() == reference.read_bytes()
        # Replacing an existing file gives the same bytes as creating it.
        write_text_atomic(target, "old\n")
        write_text_atomic(target, content)
        assert target.read_bytes() == reference.read_bytes()

    assert sorted(entry.name for entry in tmp_path.iterdir()) == sorted(
        [f"reference_{index}" for index in range(5)] + [f"target_{index}" for index in range(5)]
    )


# --- failing writes -----------------------------------------------------------


@pytest.mark.parametrize("failing_target", ["configuration.yaml", ".gui_recorder_backup_"])
async def test_disable_legacy_failure_keeps_config_and_include(
    hass: HomeAssistant, ws, config_dir: Path, failing_target: str
) -> None:
    config = write_config(config_dir, LEGACY_INCLUDE)
    included = config_dir / "recorder.yaml"
    included.write_text("purge_keep_days: 3\n", "utf-8")
    assert (await ws.call("import_legacy"))["ok"] is True
    hass.data[DOMAIN]["data"]["pending_restart"] = False

    with fail_replace_onto(failing_target):
        result = await ws.call("disable_legacy")

    assert result["ok"] is False
    assert "configuration.yaml" in result["error"]
    assert "No space left on device" in result["error"]
    assert config.read_bytes() == LEGACY_INCLUDE.encode("utf-8")
    # The include is still referenced by configuration.yaml: it must stay in place.
    assert included.read_text("utf-8") == "purge_keep_days: 3\n"
    assert not list(config_dir.glob("recorder.yaml.gui_recorder_disabled_*"))
    assert leftovers(config_dir) == []
    assert hass.data[DOMAIN]["data"]["pending_restart"] is False

    # Nothing is stuck: the same step works once the disk accepts writes again.
    result = await ws.call("disable_legacy")
    assert result["ok"] is True
    assert config.read_bytes() == b"default_config:\n# recorder: !include recorder.yaml\n"
    assert not included.exists()
    assert Path(result["renamed_include"]).read_text("utf-8") == "purge_keep_days: 3\n"


@pytest.mark.parametrize("failing_target", ["configuration.yaml", ".gui_recorder_backup_"])
async def test_enable_gui_failure_keeps_config(hass: HomeAssistant, ws, config_dir: Path, failing_target: str) -> None:
    config = write_config(config_dir, "default_config:\n")
    generated_before = read_generated_yaml(config_dir)

    with fail_replace_onto(failing_target):
        result = await ws.call("enable_gui")

    assert result["ok"] is False
    assert "configuration.yaml" in result["error"]
    assert config.read_bytes() == b"default_config:\n"
    assert read_generated_yaml(config_dir) == generated_before
    assert leftovers(config_dir) == []
    assert hass.data[DOMAIN]["data"]["pending_restart"] is False


async def test_migration_steps_report_a_failed_disk_flush(hass: HomeAssistant, ws, config_dir: Path) -> None:
    config = write_config(config_dir, LEGACY_INLINE)
    assert (await ws.call("import_legacy"))["ok"] is True

    with fail_fsync():
        disabled = await ws.call("disable_legacy")
    assert disabled["ok"] is False
    assert config.read_bytes() == LEGACY_INLINE.encode("utf-8")

    write_config(config_dir, "default_config:\n")
    with fail_fsync():
        enabled = await ws.call("enable_gui")
    assert enabled["ok"] is False
    assert config.read_bytes() == b"default_config:\n"
    assert leftovers(config_dir) == []


async def test_disable_legacy_survives_a_failed_include_rename(hass: HomeAssistant, ws, config_dir: Path) -> None:
    config = write_config(config_dir, LEGACY_INCLUDE)
    included = config_dir / "recorder.yaml"
    included.write_text("purge_keep_days: 3\n", "utf-8")
    assert (await ws.call("import_legacy"))["ok"] is True

    with patch.object(Path, "rename", side_effect=OSError(errno.EACCES, "Permission denied")):
        result = await ws.call("disable_legacy")

    # configuration.yaml was rewritten, so the step did happen and a restart is due.
    assert result["ok"] is True
    assert result["renamed_include"] is None
    assert "Permission denied" in result["warning"]
    assert config.read_bytes() == b"default_config:\n# recorder: !include recorder.yaml\n"
    assert included.exists()
    assert hass.data[DOMAIN]["data"]["pending_restart"] is True


@pytest.mark.parametrize("failure", [lambda: fail_replace_onto("gui_recorder.yaml"), fail_fsync])
async def test_generated_yaml_failure_raises_and_keeps_file(
    hass: HomeAssistant, gui_recorder, config_dir: Path, failure
) -> None:
    generated = config_dir / "gui_recorder.yaml"
    before = generated.read_bytes()
    hass.data[DOMAIN]["data"]["excluded_entities"] = ["sensor.noisy"]

    with failure(), pytest.raises(HomeAssistantError) as raised:
        await async_write_yaml(hass)

    assert "gui_recorder.yaml" in str(raised.value)
    assert "No space left on device" in str(raised.value)
    assert generated.read_bytes() == before
    assert leftovers(config_dir) == []

    await async_write_yaml(hass)
    assert b"- sensor.noisy\n" in generated.read_bytes()


async def test_toggle_reports_failed_yaml_write(hass: HomeAssistant, ws, config_dir: Path) -> None:
    generated = config_dir / "gui_recorder.yaml"
    before = generated.read_bytes()

    with fail_replace_onto("gui_recorder.yaml"):
        await ws.send_json({"id": 1000, "type": "gui_recorder/set_entity", "entity_id": "sensor.noisy", "recorded": False})
        response = await ws.receive_json()

    assert response["success"] is False
    assert response["error"]["code"] == "home_assistant_error"
    assert "gui_recorder.yaml" in response["error"]["message"]
    assert generated.read_bytes() == before
    assert leftovers(config_dir) == []


def test_helper_failure_leaves_no_temp_file(tmp_path: Path) -> None:
    from custom_components.gui_recorder.file_util import write_text_atomic

    target = tmp_path / "configuration.yaml"
    target.write_text("old\n", "utf-8")

    for failure in (lambda: fail_replace_onto("configuration.yaml"), fail_fsync):
        with failure(), pytest.raises(OSError):
            write_text_atomic(target, "new\n")
        assert target.read_text("utf-8") == "old\n"
        assert [entry.name for entry in tmp_path.iterdir()] == ["configuration.yaml"]

    # A directory that cannot take the temporary file at all.
    with pytest.raises(OSError):
        write_text_atomic(tmp_path / "missing" / "configuration.yaml", "new\n")
    assert [entry.name for entry in tmp_path.iterdir()] == ["configuration.yaml"]


def test_helper_survives_a_write_cut_short_by_the_kernel(tmp_path: Path) -> None:
    """A real failed write, not a mock: the file size limit stops it part-way.

    Path.write_text leaves a truncated 1 KiB file behind in this situation.
    """
    resource = pytest.importorskip("resource")
    from custom_components.gui_recorder.file_util import write_text_atomic

    target = tmp_path / "configuration.yaml"
    original = "recorder: !include gui_recorder.yaml\n" * 100
    target.write_text(original, "utf-8")

    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    resource.setrlimit(resource.RLIMIT_FSIZE, (1024, hard))
    try:
        with pytest.raises(OSError):
            write_text_atomic(target, "x" * 65536 + "\n")
    finally:
        resource.setrlimit(resource.RLIMIT_FSIZE, (soft, hard))

    assert target.read_text("utf-8") == original
    assert [entry.name for entry in tmp_path.iterdir()] == ["configuration.yaml"]


def test_helper_refuses_a_read_only_file() -> None:
    """Renaming needs only a writable directory; a read-only file must still be refused."""
    from custom_components.gui_recorder.file_util import write_text_atomic

    # Not tmp_path: as root the check runs as "nobody", who cannot enter it.
    workdir = Path(tempfile.mkdtemp())
    try:
        workdir.chmod(0o777)
        target = workdir / "configuration.yaml"
        target.write_text("old\n", "utf-8")
        target.chmod(0o444)

        is_root = os.geteuid() == 0
        if is_root:
            os.seteuid(65534)
        try:
            with pytest.raises(PermissionError):
                write_text_atomic(target, "new\n")
        finally:
            if is_root:
                os.seteuid(0)

        assert target.read_text("utf-8") == "old\n"
        assert [entry.name for entry in workdir.iterdir()] == ["configuration.yaml"]
    finally:
        shutil.rmtree(workdir)


# --- symlinks, permissions, ownership -----------------------------------------


async def test_symlinked_configuration_stays_a_symlink(
    hass: HomeAssistant, ws, config_dir: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    checkout = tmp_path_factory.mktemp("checkout")
    real = checkout / "ha-configuration.yaml"
    real.write_bytes(LEGACY_INLINE.encode("utf-8"))
    link = config_dir / "configuration.yaml"
    link.symlink_to(real)

    assert (await ws.call("import_legacy"))["ok"] is True
    disabled = await ws.call("disable_legacy")
    assert disabled["ok"] is True
    assert link.is_symlink()
    assert os.readlink(link) == str(real)
    assert real.read_bytes() == LEGACY_INLINE_DISABLED.encode("utf-8")

    enabled = await ws.call("enable_gui")
    assert enabled["ok"] is True
    assert link.is_symlink()
    assert real.read_bytes() == (LEGACY_INLINE_DISABLED + "\n" + GUI_INCLUDE).encode("utf-8")
    assert not real.is_symlink()

    # Backups stay next to the link, as before, and are plain copies.
    backup = Path(enabled["backup_path"])
    assert backup.parent == config_dir
    assert not backup.is_symlink()
    assert leftovers(config_dir) == []
    assert [entry.name for entry in checkout.iterdir()] == ["ha-configuration.yaml"]


async def test_symlinked_configuration_failure_keeps_link_and_target(
    hass: HomeAssistant, ws, config_dir: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    checkout = tmp_path_factory.mktemp("checkout")
    real = checkout / "ha-configuration.yaml"
    real.write_bytes(b"default_config:\n")
    link = config_dir / "configuration.yaml"
    link.symlink_to(real)

    with fail_replace_onto("ha-configuration.yaml"):
        result = await ws.call("enable_gui")

    assert result["ok"] is False
    assert link.is_symlink()
    assert real.read_bytes() == b"default_config:\n"
    assert leftovers(config_dir) == []
    assert [entry.name for entry in checkout.iterdir()] == ["ha-configuration.yaml"]


def test_helper_writes_through_a_dangling_symlink(tmp_path: Path) -> None:
    from custom_components.gui_recorder.file_util import write_text_atomic

    link = tmp_path / "link.yaml"
    link.symlink_to(tmp_path / "target.yaml")
    write_text_atomic(link, "a: 1\n")
    assert link.is_symlink()
    assert (tmp_path / "target.yaml").read_text("utf-8") == "a: 1\n"


async def test_existing_permission_bits_are_kept(hass: HomeAssistant, ws, config_dir: Path) -> None:
    config = write_config(config_dir, "default_config:\n")
    config.chmod(0o600)
    generated = config_dir / "gui_recorder.yaml"
    generated.chmod(0o664)

    assert (await ws.call("enable_gui"))["ok"] is True

    assert stat.S_IMODE(config.stat().st_mode) == 0o600
    assert stat.S_IMODE(generated.stat().st_mode) == 0o664
    assert generated.read_bytes()


async def test_new_files_follow_the_umask(hass: HomeAssistant, gui_recorder, config_dir: Path) -> None:
    """A file that did not exist is created the way Path.write_text created it."""
    reference = config_dir / "recorder.yaml"
    reference.write_text("", "utf-8")
    generated = config_dir / "gui_recorder.yaml"
    assert stat.S_IMODE(generated.stat().st_mode) == stat.S_IMODE(reference.stat().st_mode)


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() != 0, reason="changing file ownership needs root")
async def test_existing_owner_is_kept_when_running_as_root(hass: HomeAssistant, ws, config_dir: Path) -> None:
    """Home Assistant in a container often runs as root on files owned by the user."""
    config = write_config(config_dir, "default_config:\n")
    os.chown(config, 12345, 23456)

    assert (await ws.call("enable_gui"))["ok"] is True

    info = config.stat()
    assert (info.st_uid, info.st_gid) == (12345, 23456)
    assert config.read_bytes() == ("default_config:\n\n" + GUI_INCLUDE).encode("utf-8")


@pytest.mark.parametrize("code", [errno.EBUSY, errno.EXDEV])
def test_falls_back_to_in_place_write_when_rename_is_impossible(tmp_path: Path, code: int) -> None:
    """A configuration.yaml bind-mounted on its own cannot be renamed over."""
    from custom_components.gui_recorder.file_util import write_text_atomic

    target = tmp_path / "configuration.yaml"
    target.write_text("old\n", encoding="utf-8")

    with patch("custom_components.gui_recorder.file_util.os.replace", side_effect=OSError(code, os.strerror(code))):
        write_text_atomic(target, "new\n")

    assert target.read_text(encoding="utf-8") == "new\n"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["configuration.yaml"]


def test_in_place_fallback_is_not_used_for_a_full_disk(tmp_path: Path) -> None:
    from custom_components.gui_recorder.file_util import write_text_atomic

    target = tmp_path / "configuration.yaml"
    target.write_text("old\n", encoding="utf-8")

    with (
        patch("custom_components.gui_recorder.file_util.os.fsync", side_effect=OSError(errno.ENOSPC, "No space left on device")),
        pytest.raises(OSError),
    ):
        write_text_atomic(target, "new\n")

    assert target.read_text(encoding="utf-8") == "old\n"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["configuration.yaml"]
