"""State/config path resolution and dotenv helpers for gphotos-cli.

The CLI keeps *all* mutable state in a single state directory (default
``~/.config/gphotos``).  Modern filenames win, but every legacy name keeps
working so an existing installation keeps its configuration/data.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

__all__ = [
    "apply_proxy_env",
    "get_js_runner_path",
    "load_config",
    "load_dotenv",
    "resolve_config_file",
    "resolve_env_file",
    "resolve_ignored_file",
    "resolve_log_file",
    "resolve_model_dir",
    "resolve_state_dir",
    "resolve_thumb_dir",
    "resolve_trip_state_file",
]


def _as_path(value: str | Path) -> Path:
    return Path(value).expanduser()


def resolve_state_dir(explicit: str | None = None) -> Path:
    """Resolve the state directory.

    Precedence: ``explicit`` argument -> ``GPHOTOS_STATE_DIR`` -> ``~/.config/gphotos``.
    """
    if explicit:
        return _as_path(explicit)
    env = os.environ.get("GPHOTOS_STATE_DIR")
    if env:
        return _as_path(env)
    return Path.home() / ".config" / "gphotos"


def _prefer(state_dir: str | Path, *names: str) -> Path:
    """Return the first existing file in ``state_dir``; else the first name."""
    base = Path(state_dir)
    for name in names:
        candidate = base / name
        if candidate.exists():
            return candidate
    return base / names[0]


def resolve_config_file(state_dir: str | Path) -> Path:
    """Prefer ``config.json``, fall back to the legacy lab config name."""
    return _prefer(state_dir, "config.json", "gphotos_lab.config.json")


def resolve_ignored_file(state_dir: str | Path) -> Path:
    """Prefer ``ignored.json``, fall back to the legacy lab ignore list."""
    return _prefer(state_dir, "ignored.json", "gphotos_lab_ignored.json")


def resolve_trip_state_file(state_dir: str | Path) -> Path:
    """Prefer ``trip_state.json``, fall back to the legacy trip state name."""
    return _prefer(state_dir, "trip_state.json", "gphotos_trip_state.json")


def resolve_log_file(state_dir: str | Path) -> Path:
    """Prefer ``gphotos.log``, fall back to the legacy lab log name."""
    return _prefer(state_dir, "gphotos.log", "gphotos_lab.log")


def resolve_thumb_dir(cfg: dict[str, Any], state_dir: str | Path) -> Path:
    """Thumbnail cache: ``cfg["thumbDir"]`` -> ``GPHOTOS_THUMB_DIR`` -> ``state_dir/thumbs``."""
    thumb = (cfg or {}).get("thumbDir")
    if thumb:
        return _as_path(str(thumb))
    env = os.environ.get("GPHOTOS_THUMB_DIR")
    if env:
        return _as_path(env)
    return Path(state_dir) / "thumbs"


def resolve_model_dir() -> Path:
    """Model cache: ``GPHOTOS_MODEL_DIR`` -> ``~/.cache/gphotos/models``."""
    env = os.environ.get("GPHOTOS_MODEL_DIR")
    if env:
        return _as_path(env)
    return Path.home() / ".cache" / "gphotos" / "models"


def resolve_env_file(state_dir: str | Path, explicit: str | None = None) -> Path:
    """Resolve the dotenv file used for model/provider credentials.

    Precedence: ``explicit`` -> ``GPHOTOS_ENV_FILE`` -> ``state_dir/.env``
    (if it exists) -> ``state_dir.parent/.env`` (if it exists) -> ``state_dir/.env``.
    """
    if explicit:
        return _as_path(explicit)
    env = os.environ.get("GPHOTOS_ENV_FILE")
    if env:
        return _as_path(env)
    base = Path(state_dir)
    local = base / ".env"
    if local.is_file():
        return local
    parent = base.parent / ".env"
    if parent.is_file():
        return parent
    return local


def load_config(state_dir: str | Path) -> dict[str, Any]:
    """Load ``config.json`` (or its legacy alias); ``{}`` when missing/invalid."""
    path = resolve_config_file(state_dir)
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def load_dotenv(env_path: str | Path) -> dict[str, str]:
    """Parse a simple ``KEY=VALUE`` dotenv file (quotes and ``export`` allowed)."""
    values: dict[str, str] = {}
    path = Path(env_path)
    if not path.is_file():
        return values
    try:
        handle = path.open("r", encoding="utf-8")
    except OSError:
        return values
    with handle:
        for raw in handle:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            if line.startswith("export "):
                line = line[len("export ") :].strip()
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            if key:
                values[key] = value
    return values


_PROXY_KEYS = (
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "all_proxy",
    "no_proxy",
)


def apply_proxy_env(dotenv: dict[str, str]) -> None:
    """Export proxy variables from a dotenv mapping without overriding the shell."""
    for key in _PROXY_KEYS:
        value = (dotenv or {}).get(key)
        if value and key not in os.environ:
            os.environ[key] = value


def get_js_runner_path() -> Path:
    """Absolute path of the bundled ESM runner."""
    return Path(__file__).resolve().parent / "js" / "runner.mjs"
