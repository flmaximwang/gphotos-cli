"""Bridge between the Python CLI and the bundled Node/ESM automation modules.

The JS modules are executed either through ``node --input-type=module`` (for
pure state operations such as ``trip``) or through ``ego-browser nodejs`` (for
anything that needs a browser page).  The runner is fed an ESM bootstrap on
stdin that imports ``js/runner.mjs``, so no temporary files or environment
variables are lost inside the browser daemon.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from . import config, lock

__all__ = [
    "build_bootstrap_script",
    "extract_result_json",
    "extract_result_payload",
    "find_ego_bin",
    "find_node_bin",
    "run_js",
]

_RESULT_RE = re.compile(r"^RESULT_JSON (\{.*\})$", re.M)


def _is_executable(path: Path | str) -> bool:
    return os.path.isfile(path) and os.access(path, os.X_OK)


def _resolve_bin(
    env_var: str,
    name: str,
    fallbacks: tuple[Path, ...],
) -> str | None:
    raw = os.environ.get(env_var)
    if raw:
        candidate = Path(raw).expanduser()
        if os.sep in raw or raw.startswith("~"):
            if _is_executable(candidate):
                return str(candidate)
        else:
            found = shutil.which(raw)
            if found:
                return found
            if _is_executable(candidate):
                return str(candidate)

    found = shutil.which(name)
    if found:
        return found
    for fallback in fallbacks:
        if _is_executable(fallback):
            return str(fallback)
    return None


def find_ego_bin() -> str | None:
    """Locate ``ego-browser`` (env override, PATH, then common install dirs)."""
    return _resolve_bin(
        "EGO_BIN",
        "ego-browser",
        (
            Path.home() / ".local" / "bin" / "ego-browser",
            Path("/opt/homebrew/bin/ego-browser"),
            Path("/usr/local/bin/ego-browser"),
        ),
    )


def find_node_bin() -> str | None:
    """Locate ``node`` (env override, PATH, then common install dirs)."""
    return _resolve_bin(
        "NODE_BIN",
        "node",
        (Path("/opt/homebrew/bin/node"), Path("/usr/local/bin/node")),
    )


def build_bootstrap_script(
    runner_path: Path | str,
    run_cfg: dict[str, Any],
    state_dir: Path | str,
) -> str:
    """Render the ESM bootstrap consumed by ``node``/``ego-browser nodejs``."""
    runner = json.dumps(str(runner_path), ensure_ascii=False)
    cfg = json.dumps(run_cfg or {}, ensure_ascii=False)
    state = json.dumps(str(state_dir), ensure_ascii=False)
    return (
        'import { pathToFileURL } from "node:url";\n'
        f"const {{ run }} = await import(pathToFileURL({runner}).href);\n"
        f"await run({cfg}, {{ "
        'taskSpace: typeof taskSpace === "function" ? taskSpace : undefined, '
        'listTaskSpaces: typeof listTaskSpaces === "function" ? listTaskSpaces : undefined, '
        'takeOverTaskSpace: typeof takeOverTaskSpace === "function" ? takeOverTaskSpace : undefined, '
        'claimTaskSpace: typeof claimTaskSpace === "function" ? claimTaskSpace : undefined, '
        f"stateDir: {state} }});\n"
    )


def extract_result_payload(raw_output: str) -> str | None:
    """Return the JSON payload of the last ``RESULT_JSON {...}`` line."""
    hits = _RESULT_RE.findall(raw_output or "")
    return hits[-1] if hits else None


def extract_result_json(raw_output: str) -> dict[str, Any] | None:
    """Parse the last ``RESULT_JSON {...}`` line; ``None`` when absent/invalid."""
    payload = extract_result_payload(raw_output)
    if payload is None:
        return None
    try:
        parsed = json.loads(payload)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _lock_timeout() -> float:
    raw = os.environ.get("GPHOTOS_LOCK_TIMEOUT", "1800")
    try:
        return float(raw)
    except (TypeError, ValueError):
        return 1800.0


def _sanitize_space_id(space_id: str | int | None) -> str | None:
    if space_id is None:
        return None
    raw = str(space_id).strip()
    if not raw:
        return None
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", raw)


def _state_lock_path(
    state_dir: Path,
    space_id: str | int | None = None,
    *,
    session_meta: bool = False,
) -> Path:
    override = os.environ.get("GPHOTOS_LOCK_FILE")
    if override:
        return Path(override).expanduser()
    safe_space = _sanitize_space_id(space_id)
    if safe_space:
        return state_dir / f".gphotos.space-{safe_space}.lock"
    if session_meta:
        return state_dir / ".gphotos.sessions.lock"
    return state_dir / ".gphotos.lock"


def _run_process(cmd: list[str], script: str) -> tuple[int, str]:
    try:
        proc = subprocess.run(
            cmd,
            input=script,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as exc:
        return 127, f"failed to run {cmd[0]}: {exc}\n"
    return proc.returncode, proc.stdout or ""


def _append_log(state_dir: Path, cmd_name: str, rc: int, output: str) -> None:
    header = (
        f"===== {time.strftime('%Y-%m-%d %H:%M:%S')} "
        f"cmd={cmd_name} rc={rc} ====="
    )
    try:
        lock.append_log(
            config.resolve_log_file(state_dir),
            state_dir / ".gphotos_log.lock",
            header,
            output,
            max_lines=2000,
        )
    except Exception:  # logging must never break the actual command
        pass


def run_js(
    run_cfg: dict[str, Any],
    *,
    state_dir: Path,
    needs_browser: bool = True,
    cmd_name: str = "run",
    space_id: str | int | None = None,
) -> tuple[int, str, dict[str, Any] | None]:
    """Execute ``run_cfg`` through the JS runner.

    Returns ``(rc, combined_output, parsed_result_json)``.  Browser runs are
    wrapped in an ``flock`` lock unless ``GPHOTOS_NO_LOCK=1``:
    - per-space lock (``.gphotos.space-<id>.lock``) when targeting a TaskSpace
    - session metadata lock (``.gphotos.sessions.lock``) for ``launch`` / ``status`` / ``close --all``
    - shared ephemeral lock (``.gphotos.lock``) for one-shot runs.
    """
    state_dir = Path(state_dir).expanduser()
    state_dir.mkdir(parents=True, exist_ok=True)
    runner = config.get_js_runner_path()
    script = build_bootstrap_script(runner, run_cfg, state_dir)

    if not needs_browser:
        node = find_node_bin()
        if not node:
            message = "⚠️ node not found (set NODE_BIN or install Node.js)"
            return 127, message + "\n", None
        rc, output = _run_process([node, "--input-type=module"], script)
        _append_log(state_dir, cmd_name, rc, output)
        return rc, output, extract_result_json(output)

    ego = find_ego_bin()
    if not ego:
        message = "⚠️ 找不到 ego-browser (set EGO_BIN or install ego-browser)"
        return 1, message + "\n", None

    mode = str((run_cfg or {}).get("mode") or "")
    effective_space = space_id
    if effective_space is None and isinstance(run_cfg, dict):
        effective_space = run_cfg.get("spaceId")
        if effective_space is None:
            effective_space = run_cfg.get("space_id")
        if effective_space is None and mode == "close":
            close_opts = (run_cfg.get("extra") or {}).get("close") or {}
            if not close_opts.get("all") and not close_opts.get("expired"):
                effective_space = close_opts.get("spaceId")

    session_meta = mode in ("launch", "session_status", "close") and effective_space is None

    command = [ego, "nodejs"]
    if os.environ.get("GPHOTOS_NO_LOCK") == "1":
        rc, output = _run_process(command, script)
    else:
        timeout = _lock_timeout()
        lock_path = _state_lock_path(
            state_dir,
            effective_space,
            session_meta=session_meta,
        )
        try:
            with lock.acquire_lock(
                lock_path,
                timeout,
                cmd_info=[cmd_name, *command],
            ):
                rc, output = _run_process(command, script)
        except lock.LockTimeout as exc:
            output = f"Error: {exc}\n"
            _append_log(state_dir, cmd_name, lock.LOCK_TIMEOUT_RC, output)
            return lock.LOCK_TIMEOUT_RC, output, None

    _append_log(state_dir, cmd_name, rc, output)
    return rc, output, extract_result_json(output)
