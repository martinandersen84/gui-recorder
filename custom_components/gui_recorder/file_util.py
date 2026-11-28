"""Crash-safe replacement of the files Home Assistant needs in order to start."""
from __future__ import annotations

import contextlib
import errno
import os
import secrets
import stat

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError

# Errors that mean "this file cannot be replaced by a rename here", not "the write
# failed": a configuration.yaml bind-mounted on its own into a container (EBUSY /
# EXDEV) or living in a directory the process may not create files in (EACCES /
# EPERM / EROFS). Those setups worked with a plain in-place write, so they keep it.
_RENAME_IMPOSSIBLE = frozenset({errno.EBUSY, errno.EXDEV, errno.EACCES, errno.EPERM, errno.EROFS})


def _write_in_place(target: str, content: str) -> None:
    with open(target, "w", encoding="utf-8") as handle:
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())


def write_text_atomic(path: str | os.PathLike[str], content: str) -> None:
    """Write content to path as UTF-8 so that the file is either old or new, never partial.

    Path.write_text truncates the file and then writes it, so a crash, power cut
    or full disk in between leaves it empty or half-written. Here the content
    goes to a temporary file in the same directory, is flushed to disk and is
    then renamed over the destination in a single step.

    - The bytes are exactly those Path.write_text(content, "utf-8") writes.
    - A symlink is followed: its target is replaced and the link stays a link.
    - An existing file keeps its permission bits and, where the process is
      allowed to set them, its owner and group. A new file gets the umask
      default, as with Path.write_text.

    Raises OSError. In that case the destination is untouched and the temporary
    file is removed.

    Where the file cannot be replaced by a rename at all (see _RENAME_IMPOSSIBLE)
    it is written in place, as it was before this helper existed.

    Home Assistant's own write_utf8_file_atomic is not used because it replaces
    a symlink with a regular file, forces mode 0644 or 0600, and writes text
    with the locale's encoding (passing bytes needs its mode argument, which
    the oldest supported release, 2024.1, does not have).
    """
    target = os.path.realpath(path)
    try:
        _replace_via_temp_file(target, content)
    except OSError as err:
        if err.errno not in _RENAME_IMPOSSIBLE:
            raise
        _write_in_place(target, content)


def _replace_via_temp_file(target: str, content: str) -> None:
    directory, name = os.path.split(target)

    try:
        existing = os.stat(target)
    except FileNotFoundError:
        existing = None
    if existing is not None:
        # A rename only needs a writable directory. Keep failing on a file that
        # cannot be opened for writing (read-only, immutable), as writing to it
        # in place did.
        os.close(os.open(target, os.O_WRONLY))

    tmp_path = os.path.join(directory, f".{name}.{secrets.token_hex(8)}.tmp")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(tmp_path, flags, 0o666)
    try:
        with open(fd, "w", encoding="utf-8") as handle:
            if existing is not None:
                # Before any content is written, so the data is never readable
                # by more users than the file it replaces.
                created = os.fstat(fd)
                if (existing.st_uid, existing.st_gid) != (created.st_uid, created.st_gid):
                    try:
                        os.fchown(fd, existing.st_uid, existing.st_gid)
                    except OSError:
                        # Not root: the owner cannot be given away, the group often can.
                        with contextlib.suppress(OSError):
                            os.fchown(fd, -1, existing.st_gid)
                os.fchmod(fd, stat.S_IMODE(existing.st_mode))
            handle.write(content)
            handle.flush()
            os.fsync(fd)
        os.replace(tmp_path, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise

    # Make the rename itself durable. The file is already complete either way,
    # so a filesystem that cannot sync a directory is not an error.
    with contextlib.suppress(OSError):
        dir_fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)


async def async_write_text_atomic(hass: HomeAssistant, path: str | os.PathLike[str], content: str) -> None:
    """Run write_text_atomic in the executor; a failure is raised as HomeAssistantError."""
    try:
        await hass.async_add_executor_job(write_text_atomic, path, content)
    except OSError as err:
        raise HomeAssistantError(f"Could not write {path}: {err}") from err
