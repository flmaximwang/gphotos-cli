"""Kernel-level ``flock`` and atomic state helpers (macOS/Linux safe).

Every mutating CLI action that shares state (the JS bridge, the log, the
ignore list) runs under one ``flock`` so concurrent invocations cannot
corrupt the JSON files or interleave log writes.
"""

from __future__ import annotations

import errno
import fcntl
import json
import os
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

__all__ = [
    "LOCK_TIMEOUT_RC",
    "LockTimeout",
    "acquire_lock",
    "append_log",
    "atomic_write_text",
    "record_ignore",
]

#: Exit status used by the CLI when a lock cannot be acquired in time.
LOCK_TIMEOUT_RC = 75

_POLL_SECONDS = 0.25


class LockTimeout(RuntimeError):
    """Raised when ``acquire_lock`` cannot get the lock before its deadline."""

    rc = LOCK_TIMEOUT_RC

    def __init__(self, lock_path: Path | str, timeout: float, holder: str = ""):
        self.lock_path = Path(lock_path)
        self.timeout = timeout
        self.holder = holder
        message = f"lock timeout after {timeout:g}s on {self.lock_path}"
        if holder:
            message += f" (held by {holder})"
        super().__init__(message)


def _read_holder(fd: Any) -> str:
    try:
        fd.seek(0)
        return fd.read().strip()
    except Exception:  # pragma: no cover - defensive, fd may be closed
        return ""


def _write_holder(fd: Any, cmd_info: list[str] | tuple[str, ...] | None) -> None:
    if not cmd_info:
        return
    try:
        fd.seek(0)
        fd.truncate()
        info = {
            "pid": os.getpid(),
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "cmd": " ".join(str(part) for part in list(cmd_info)[:6]),
        }
        fd.write(json.dumps(info, ensure_ascii=False) + "\n")
        fd.flush()
    except Exception:  # pragma: no cover - holder info is advisory only
        pass


@contextmanager
def acquire_lock(
    lock_path: Path | str,
    timeout: float,
    cmd_info: list[str] | None = None,
) -> Iterator[Any]:
    """Hold an exclusive kernel ``flock`` for the duration of the block.

    ``timeout`` is in seconds; a negative value waits forever.  On timeout a
    :class:`LockTimeout` (``rc == 75``) is raised.  The returned handle is the
    open lock file; holder metadata is written when ``cmd_info`` is given.
    """
    path = Path(lock_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = open(path, "a+", encoding="utf-8")
    deadline = None if timeout < 0 else time.monotonic() + float(timeout)
    warned = False
    try:
        while True:
            try:
                fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN):
                    raise
                now = time.monotonic()
                if deadline is not None and now >= deadline:
                    raise LockTimeout(path, timeout, _read_holder(fd))
                if not warned:
                    holder = _read_holder(fd)
                    print(
                        f"[gphotos] waiting for lock {path}"
                        + (f" (held by {holder})" if holder else ""),
                        file=sys.stderr,
                        flush=True,
                    )
                    warned = True
                if deadline is None:
                    sleep_for = _POLL_SECONDS
                else:
                    sleep_for = min(_POLL_SECONDS, max(0.02, deadline - now))
                time.sleep(sleep_for)

        _write_holder(fd, cmd_info)
        try:
            yield fd
        finally:
            try:
                fd.seek(0)
                fd.truncate()
                fd.flush()
            except Exception:  # pragma: no cover - best effort cleanup
                pass
            try:
                fcntl.flock(fd.fileno(), fcntl.LOCK_UN)
            except OSError:  # pragma: no cover
                pass
    finally:
        fd.close()


def atomic_write_text(path: Path | str, content: str) -> None:
    """Write ``content`` to ``path`` atomically (temp file + ``os.replace``)."""
    target = Path(path)
    parent = target.parent if str(target.parent) else Path(".")
    parent.mkdir(parents=True, exist_ok=True)
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(parent),
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            tmp_path = handle.name
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:  # pragma: no cover
                pass


def append_log(
    log_path: Path | str,
    lock_path: Path | str,
    header: str,
    content: str,
    max_lines: int = 2000,
) -> None:
    """Append a block to the shared log, then rotate it to ``max_lines``."""
    target = Path(log_path)
    with acquire_lock(lock_path, 30.0, cmd_info=["append-log", str(target)]):
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("a", encoding="utf-8") as handle:
            if header:
                handle.write(header + "\n")
            handle.write(content)
            if content and not content.endswith("\n"):
                handle.write("\n")

        if max_lines > 0:
            try:
                with target.open("r", encoding="utf-8", errors="replace") as handle:
                    lines = handle.readlines()
            except OSError:  # pragma: no cover - nothing to rotate
                return
            if len(lines) > max_lines:
                atomic_write_text(target, "".join(lines[-max_lines:]))


def record_ignore(
    ignored_path: Path | str,
    lock_path: Path | str,
    key: str,
    reason: str = "ignored",
    ttl_days: int = 60,
) -> dict[str, Any]:
    """Add ``key`` to the ignore DB and prune entries older than ``ttl_days``."""
    if not key:
        raise ValueError("ignore key must not be empty")
    target = Path(ignored_path)
    with acquire_lock(lock_path, 30.0, cmd_info=["ignore", str(target)]):
        try:
            with target.open("r", encoding="utf-8") as handle:
                db = json.load(handle)
            if not isinstance(db, dict):
                db = {"keys": {}}
        except (OSError, ValueError):
            db = {"keys": {}}

        keys = db.get("keys")
        if not isinstance(keys, dict):
            keys = {}
            db["keys"] = keys

        now = int(time.time())
        cutoff = now - max(0, int(ttl_days)) * 86400
        for existing in list(keys.keys()):
            entry = keys.get(existing)
            try:
                timestamp = int(entry.get("ts", now)) if isinstance(entry, dict) else now
            except (TypeError, ValueError):
                timestamp = now
            if timestamp < cutoff:
                del keys[existing]

        keys[key] = {"reason": reason, "ts": now}
        atomic_write_text(target, json.dumps(db, ensure_ascii=False, indent=2) + "\n")
        return {"ignored": key, "reason": reason, "total": len(keys)}
