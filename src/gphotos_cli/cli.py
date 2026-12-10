"""Command-line entry point for ``gphotos`` / ``gphotos-cli``.

The Python layer resolves configuration, parses arguments into the same
``runCfg`` documents the legacy shell CLI produced, and hands the JSON to the
bundled Node runner (see :mod:`gphotos_cli.bridge`).  ``classify`` and ``rate``
are delegated to their Python modules lazily, so ``--help`` and every
non-ML command start instantly without importing torch.
"""

from __future__ import annotations

import importlib
import json
import math
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

from . import __version__, bridge, config, lock, monitor

__all__ = ["Command", "UsageError", "main", "parse_command"]

EDIT_SUBCOMMANDS = (
    "date",
    "time",
    "datetime",
    "location",
    "loc",
)

_EDIT_DESC_SUBCOMMANDS = ("description", "desc", "caption")

_KEY_RE = re.compile(r"^AF1Qip[A-Za-z0-9_-]{20,}$")
_SHIFT_RE = re.compile(r"^[+-]\d+[dhm]$", re.I)
_DATE_RE = re.compile(r"^\d{4}-\d{1,2}-\d{1,2}")
_TIME_RE = re.compile(r"^\d{1,2}:\d{2}")

_EDIT_VALUE_FLAGS = {
    "--date",
    "--time",
    "--tz",
    "--shift",
    "--location",
    "--loc",
    "--pick",
    "--replace",
    "--window-hours",
    "--max-hours",
}

_EDIT_REJECTED_DESC_FLAGS = {
    "--description",
    "--desc",
    "--caption",
    "--text",
    "--clear-description",
    "--clear-caption",
    "--append",
}

_TRIP_USAGE = (
    "gphotos trip show | set (--place NAME | --resident) --start YYYY.MM.DD "
    "[--album TITLE] | clear"
)

USAGE = f"""Usage: gphotos <subcommand> [options] [args...]

Global options (accepted before the subcommand):
  -V, --version                 Print `gphotos-cli <version>` and exit
  --state-dir PATH              State directory (default: $GPHOTOS_STATE_DIR
                                or ~/.config/gphotos)
  --env-file PATH               Dotenv file with model/provider credentials
                                (default: $GPHOTOS_ENV_FILE or <state-dir>/.env)
  --space ID                    Reuse an open ego-browser TaskSpace session
                                (also accepted after any browser subcommand or
                                via $GPHOTOS_SPACE_ID; omit for ephemeral mode)

Subcommands:
  launch [--name NAME] [--ttl SECONDS] [--id-only]
                                Create and warm a reusable ego-browser TaskSpace
                                on photos.google.com (p1); prints space_id JSON
  close [ID] [--space ID | --all | --expired]
                                Finish and close TaskSpace session(s) cleanly
  status [--offline]            List tracked TaskSpace sessions (reconciled with
                                ego-browser unless --offline)
  monitor [--days N] [--limit N]
                                Deterministic 3D cron monitor output
                                (STATUS: IDLE / ACTION_NEEDED / ERROR); exits 0
  scan [--days N] [--limit N]   Read-only 3D feed scan + trip/backfill plan
  metadata|meta|info [--with-download-info|--no-download-info] <key...>
                                Fetch photo metadata (time, TZ, GPS, place,
                                resident match, albums, dimensions)
  trip show | set (--place NAME | --resident) --start YYYY.MM.DD [--album TITLE] | clear
                                Inspect or update the persisted trip state
  thumbs [--limit N] <key...>   Export thumbnails for visual classification
  classify <target...>          Delegate to `gphotos_cli.classify` (composable;
                                --classes, --rate, --classifier, --rater, ...)
  rate <target...>              Delegate to `gphotos_cli.rate` (LAION aesthetic)
  put|apply [--album NAME]... [--no-archive] [--dry-run] <key...>
                                Add to albums (auto-created) -> verify ->
                                archive -> verify
  put --document|--doc TYPE [--no-archive] [--dry-run] <key...>
  put --screenshot|--screenshots [--no-archive] [--dry-run] <key...>
                                Native "Add to documents" / "Add to screenshots"
  take [--album NAME]... [--album-key KEY] [--unarchive] [--dry-run] <key...>
                                Remove photos from album(s) (keeps photos in
                                library; optional --unarchive)
  take --document|--doc [TYPE] [--unarchive] [--dry-run] <key...>
  take --screenshot|--screenshots [--unarchive] [--dry-run] <key...>
                                Native "Remove from documents" / "Remove from
                                screenshots" (optional --unarchive)
  archive [--allow-no-album] <key...>
  archive --album NAME [--dry-run] [--limit N]
                                Archive photos (default requires managed album)
  delete|trash <key...>         Move photos to trash (30-day recovery)
  delete|trash --album NAME [--album-key KEY] [--dry-run] [--all-duplicates] [--force]
                                Delete album(s) only (photos remain in library)
  ignore <key> [reason]         Record a photo in the ignore list (60-day TTL)
  upload [--album NAME] [--archive] [--dry-run] <file...>
                                Upload local files to Google Photos
  download --album NAME [--album-key KEY] [--out DIR] [--limit N]
           [--overwrite] [--dry-run] [--no-exif-check]
  download <key...> [--out DIR] [--overwrite] [--dry-run] [--no-exif-check]
                                Download album/photos and verify EXIF integrity
  edit [date|time|datetime|location|loc] <key...> [options]
                                File-backed EXIF/MotionPhoto metadata edit
                                (date/time/tz and location only; never UI-only).
                                Options: --date, --time, --tz (+08:00|IANA|auto|keep),
                                  --shift, --location "Place|lat,lng" [--pick N],
                                  --clear-location, --clear (with `location`),
                                  --replace yes|no (default yes; --keep-old alias),
                                  --force, --dry-run,
                                  --auto-location (or --auto with `location`),
                                  --window-hours/--max-hours N,
                                  --force-location
  describe <key...> "text" | --text "text" | --clear [--append] [--dry-run]
                                Edit Google Photos item description (UI-backed)
  unclassified [options]        Find photos not in any album and add them to the
                                target album (default: ❓未归档)
                                Options: --album NAME, --dry-run, --limit N, --days N,
                                  --since YYYY-MM-DD, --until YYYY-MM-DD,
                                  --main-only|--no-archived, --archived-only,
                                  --batch-size N (1-100, default 50), --skip-meta,
                                  --archive
"""


class UsageError(Exception):
    """Invalid command line (the CLI exits with status 2)."""


@dataclass
class Command:
    """A parsed command, ready for dispatch."""

    name: str
    state_dir: Path
    env_file: Path
    run_cfg: dict[str, Any] | None = None
    needs_browser: bool = True
    cmd_name: str = ""
    monitor_mode: bool = False
    delegate: str | None = None
    args: list[str] = field(default_factory=list)
    space_id: str | int | None = None
    id_only: bool = False


# ---------------------------------------------------------------------------
# small parsing helpers
# ---------------------------------------------------------------------------


def _err(message: str) -> None:
    raise UsageError(message)


def _need(args: Sequence[str], index: int, flag: str, prefix: str) -> str:
    if index + 1 >= len(args):
        _err(f"{prefix}: {flag} requires a value")
    return args[index + 1]


def _split_eq(token: str) -> tuple[str, str] | None:
    if token.startswith("--") and "=" in token:
        flag, value = token.split("=", 1)
        return flag, value
    return None


def _int_value(raw: str, flag: str, prefix: str, minimum: int | None = None) -> int:
    try:
        value = int(raw, 10)
    except (TypeError, ValueError):
        _err(f"{prefix}: {flag} must be an integer, got {raw!r}")
    if minimum is not None and value < minimum:
        _err(f"{prefix}: {flag} must be >= {minimum}, got {raw!r}")
    return value


def _positive_float(raw: str, flag: str, prefix: str) -> float:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        _err(f"{prefix}: {flag} must be a positive number, got {raw!r}")
    if not math.isfinite(value) or value <= 0:
        _err(f"{prefix}: {flag} must be a positive number, got {raw!r}")
    return value


def _pick_value(raw: str) -> int:
    try:
        value = int(raw, 10)
    except (TypeError, ValueError):
        _err(f"edit: --pick must be a positive integer, got {raw!r}")
    if value < 1:
        _err(f"edit: --pick must be a positive integer, got {raw!r}")
    return value


# ---------------------------------------------------------------------------
# global options
# ---------------------------------------------------------------------------


def _normalize_space_id(raw: str | int | None) -> str | int | None:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    if s.isdigit():
        return int(s, 10)
    return s


def _split_globals(
    argv: Sequence[str],
) -> tuple[str | None, str | None, str | None, list[str], str | None]:
    state_arg: str | None = None
    env_arg: str | None = None
    space_arg: str | None = None
    index = 0
    while index < len(argv):
        token = argv[index]
        if token in ("--version", "-V"):
            return state_arg, env_arg, space_arg, [], "version"
        if token in ("-h", "--help"):
            return state_arg, env_arg, space_arg, [], "help"
        if token == "--state-dir":
            state_arg = _need(argv, index, token, "gphotos")
            index += 2
            continue
        if token.startswith("--state-dir="):
            state_arg = token.split("=", 1)[1]
            index += 1
            continue
        if token == "--env-file":
            env_arg = _need(argv, index, token, "gphotos")
            index += 2
            continue
        if token.startswith("--env-file="):
            env_arg = token.split("=", 1)[1]
            index += 1
            continue
        if token == "--space":
            space_arg = _need(argv, index, token, "gphotos")
            index += 2
            continue
        if token.startswith("--space="):
            space_arg = token.split("=", 1)[1]
            index += 1
            continue
        if token.startswith("-") and token != "-":
            _err(f"unknown global option: {token}")
        break
    return state_arg, env_arg, space_arg, list(argv[index:]), None


def _extract_space_flag(
    args: Sequence[str], prefix: str
) -> tuple[str | None, list[str]]:
    space_arg: str | None = None
    remaining: list[str] = []
    index = 0
    after_dd = False
    while index < len(args):
        token = args[index]
        if after_dd:
            remaining.append(token)
            index += 1
            continue
        if token == "--":
            after_dd = True
            remaining.append(token)
            index += 1
            continue
        if token == "--space":
            space_arg = _need(args, index, token, prefix)
            index += 2
            continue
        if token.startswith("--space="):
            space_arg = token.split("=", 1)[1]
            index += 1
            continue
        remaining.append(token)
        index += 1
    return space_arg, remaining


def _parse_launch(args: Sequence[str]) -> tuple[dict[str, Any], bool]:
    opts: dict[str, Any] = {}
    id_only = False
    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--name":
            opts["name"] = _need(args, index, token, "launch")
            index += 2
        elif eq and eq[0] == "--name":
            opts["name"] = eq[1]
            index += 1
        elif token == "--ttl":
            opts["ttlSec"] = _int_value(
                _need(args, index, token, "launch"), "--ttl", "launch", minimum=60
            )
            index += 2
        elif eq and eq[0] == "--ttl":
            opts["ttlSec"] = _int_value(eq[1], "--ttl", "launch", minimum=60)
            index += 1
        elif token == "--id-only":
            id_only = True
            index += 1
        elif token == "--json":
            id_only = False
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"launch: unknown option {token}")
        else:
            _err(f"launch: unexpected argument {token}")
    return {"mode": "launch", "extra": {"launch": opts}}, id_only


def _parse_close(
    args: Sequence[str], inherited_space: str | int | None
) -> tuple[dict[str, Any], str | int | None]:
    close_all = False
    close_expired = False
    explicit_space: str | int | None = None
    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--all":
            close_all = True
            index += 1
        elif token == "--expired":
            close_expired = True
            index += 1
        elif token == "--space":
            explicit_space = _normalize_space_id(_need(args, index, token, "close"))
            index += 2
        elif eq and eq[0] == "--space":
            explicit_space = _normalize_space_id(eq[1])
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"close: unknown option {token}")
        else:
            if explicit_space is not None:
                _err(f"close: unexpected extra space id {token}")
            explicit_space = _normalize_space_id(token)
            index += 1

    target_space = explicit_space if explicit_space is not None else inherited_space
    if not close_all and not close_expired and target_space is None:
        _err("close: specify --space <id>, set GPHOTOS_SPACE_ID, or pass --all / --expired")

    opts: dict[str, Any] = {
        "all": close_all,
        "expired": close_expired,
    }
    if target_space is not None and not close_all and not close_expired:
        opts["spaceId"] = target_space
    elif explicit_space is not None:
        opts["spaceId"] = explicit_space

    cfg: dict[str, Any] = {"mode": "close", "extra": {"close": opts}}
    lock_space = opts.get("spaceId") if (not close_all and not close_expired) else None
    if lock_space is not None:
        cfg["spaceId"] = lock_space
    return cfg, lock_space


def _parse_status(args: Sequence[str]) -> tuple[dict[str, Any], bool]:
    offline = False
    index = 0
    while index < len(args):
        token = args[index]
        if token == "--offline":
            offline = True
            index += 1
        elif token == "--json":
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"status: unknown option {token}")
        else:
            _err(f"status: unexpected argument {token}")
    return {"mode": "session_status"}, (not offline)


# ---------------------------------------------------------------------------
# per-subcommand parsers (all return the JS runCfg)
# ---------------------------------------------------------------------------


def _parse_scan(args: Sequence[str], prefix: str) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "scan"}
    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--days":
            cfg["days"] = _int_value(_need(args, index, token, prefix), token, prefix, 0)
            index += 2
        elif eq and eq[0] == "--days":
            cfg["days"] = _int_value(eq[1], "--days", prefix, 0)
            index += 1
        elif token == "--limit":
            cfg["limit"] = _int_value(_need(args, index, token, prefix), token, prefix, 0)
            index += 2
        elif eq and eq[0] == "--limit":
            cfg["limit"] = _int_value(eq[1], "--limit", prefix, 0)
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"{prefix}: unknown option {token}")
        else:
            _err(f"{prefix}: unexpected argument {token}")
    return cfg


def _parse_metadata(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "metadata"}
    options: dict[str, Any] = {}
    keys: list[str] = []
    index = 0
    while index < len(args):
        token = args[index]
        if token == "--with-download-info":
            options["withDownloadInfo"] = True
            index += 1
        elif token == "--no-download-info":
            options["withDownloadInfo"] = False
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"metadata: unknown option {token}")
        else:
            keys.append(token)
            index += 1
    if not keys:
        _err(
            "usage: gphotos metadata [--with-download-info|--no-download-info] "
            "<key1> [key2 ...]"
        )
    cfg["keys"] = keys
    if options:
        cfg["extra"] = {"metadata": options}
    return cfg


def _parse_trip(args: Sequence[str]) -> dict[str, Any]:
    sub = args[0] if args else "show"
    rest = list(args[1:]) if args else []
    options: dict[str, Any] = {"action": sub}

    if sub in ("show", "clear"):
        if rest:
            _err(f"trip {sub}: unexpected argument(s): {' '.join(rest)}")
    elif sub == "set":
        index = 0
        while index < len(rest):
            token = rest[index]
            if token == "--resident":
                options["resident"] = True
                index += 1
                continue
            if token in ("--place", "--start", "--album"):
                options[token[2:]] = _need(rest, index, token, "trip set")
                index += 2
                continue
            eq = _split_eq(token)
            if eq and eq[0] in ("--place", "--start", "--album"):
                options[eq[0][2:]] = eq[1]
                index += 1
                continue
            _err(f"trip set: unexpected argument {token}")
        if not options.get("start"):
            _err(f"usage: {_TRIP_USAGE}")
        if options.get("resident") and options.get("place"):
            _err("trip set: --place and --resident are mutually exclusive")
        if not options.get("resident") and not options.get("place"):
            _err(f"usage: {_TRIP_USAGE}")
    else:
        _err(f"usage: {_TRIP_USAGE}")

    return {"mode": "trip_state", "extra": {"trip": options}}


def _parse_thumbs(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "thumbs"}
    keys: list[str] = []
    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--limit":
            cfg["limit"] = _int_value(_need(args, index, token, "thumbs"), token, "thumbs", 0)
            index += 2
        elif eq and eq[0] == "--limit":
            cfg["limit"] = _int_value(eq[1], "--limit", "thumbs", 0)
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"thumbs: unknown option {token}")
        else:
            keys.append(token)
            index += 1
    cfg["keys"] = keys
    return cfg


def _parse_put(args: Sequence[str], prefix: str) -> dict[str, Any]:
    cfg: dict[str, Any] = {}
    albums: list[str] = []
    put_opts: dict[str, Any] = {}
    doc_type: str | None = None
    dry_run = False
    keys: list[str] = []

    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--album":
            albums.append(_need(args, index, token, prefix))
            index += 2
        elif eq and eq[0] == "--album":
            albums.append(eq[1])
            index += 1
        elif token in ("--document", "--doc"):
            doc_type = _need(args, index, token, prefix)
            index += 2
        elif eq and eq[0] in ("--document", "--doc"):
            doc_type = eq[1]
            index += 1
        elif token in ("--screenshot", "--screenshots"):
            doc_type = "screenshots"
            index += 1
        elif token == "--no-archive":
            put_opts["noArchive"] = True
            index += 1
        elif token == "--dry-run":
            dry_run = True
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"{prefix}: unknown option {token}")
        else:
            keys.append(token)
            index += 1

    if not keys:
        _err(
            f"usage: gphotos {prefix} [--album NAME]... [--no-archive] "
            "<key1> [key2 ...]\n"
            f"       gphotos {prefix} --document TYPE [--no-archive] [--dry-run] "
            "<key1> [key2 ...]\n"
            f"       gphotos {prefix} --screenshot [--no-archive] [--dry-run] "
            "<key1> [key2 ...]"
        )
    if doc_type and albums:
        _err(f"{prefix}: cannot combine --document/--screenshot with --album")

    cfg["keys"] = keys
    if dry_run:
        cfg["dryRun"] = True
    if doc_type:
        cfg["mode"] = "put_document"
        cfg["extra"] = {
            "document": {
                "type": doc_type,
                "noArchive": bool(put_opts.get("noArchive")),
                "dryRun": dry_run,
            }
        }
    else:
        if not albums:
            _err(f"{prefix}: at least one --album NAME is required (or use --document/--screenshot)")
        cfg["mode"] = "put_keys"
        cfg["albums"] = albums
        if put_opts:
            cfg["extra"] = {"put": put_opts}
    return cfg


def _parse_take(args: Sequence[str], prefix: str = "take") -> dict[str, Any]:
    cfg: dict[str, Any] = {}
    albums: list[str] = []
    album_key: str | None = None
    doc_kind: str | None = None
    unarchive = False
    dry_run = False
    keys: list[str] = []

    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--album":
            albums.append(_need(args, index, token, prefix))
            index += 2
        elif eq and eq[0] == "--album":
            albums.append(eq[1])
            index += 1
        elif token == "--album-key":
            album_key = _need(args, index, token, prefix)
            index += 2
        elif eq and eq[0] == "--album-key":
            album_key = eq[1]
            index += 1
        elif token in ("--document", "--doc"):
            if doc_kind == "screenshot":
                _err(f"{prefix}: cannot combine --document and --screenshot")
            doc_kind = "document"
            # Optional document type argument (tolerated for symmetry with `put --document TYPE`)
            if (
                index + 1 < len(args)
                and not args[index + 1].startswith("-")
                and not _KEY_RE.match(args[index + 1])
            ):
                index += 2
            else:
                index += 1
        elif eq and eq[0] in ("--document", "--doc"):
            if doc_kind == "screenshot":
                _err(f"{prefix}: cannot combine --document and --screenshot")
            doc_kind = "document"
            index += 1
        elif token in ("--screenshot", "--screenshots"):
            if doc_kind == "document":
                _err(f"{prefix}: cannot combine --document and --screenshot")
            doc_kind = "screenshot"
            index += 1
        elif token == "--unarchive":
            unarchive = True
            index += 1
        elif token == "--dry-run":
            dry_run = True
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"{prefix}: unknown option {token}")
        else:
            keys.append(token)
            index += 1

    if not keys:
        _err(
            f"usage: gphotos {prefix} [--album NAME]... [--album-key KEY] [--unarchive] [--dry-run] "
            "<key1> [key2 ...]\n"
            f"       gphotos {prefix} --document [TYPE] [--unarchive] [--dry-run] "
            "<key1> [key2 ...]\n"
            f"       gphotos {prefix} --screenshot [--unarchive] [--dry-run] "
            "<key1> [key2 ...]"
        )
    if doc_kind and (albums or album_key):
        _err(f"{prefix}: cannot combine --document/--screenshot with --album/--album-key")

    cfg["keys"] = keys
    if dry_run:
        cfg["dryRun"] = True
    if doc_kind:
        cfg["mode"] = "take_document"
        cfg["extra"] = {
            "take": {
                "kind": doc_kind,
                "unarchive": unarchive,
                "dryRun": dry_run,
            }
        }
    else:
        if not albums and not album_key:
            _err(
                f"{prefix}: at least one --album NAME or --album-key KEY is required "
                "(or use --document/--screenshot)"
            )
        cfg["mode"] = "take_keys"
        if albums:
            cfg["albums"] = albums
        take_opts: dict[str, Any] = {
            "unarchive": unarchive,
            "dryRun": dry_run,
        }
        if albums:
            take_opts["albums"] = albums
        if album_key:
            take_opts["albumKey"] = album_key
        cfg["extra"] = {"take": take_opts}
    return cfg


def _parse_archive(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {}
    allow_no_album = False
    dry_run = False
    album: str | None = None
    limit: int | None = None
    keys: list[str] = []

    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--allow-no-album":
            allow_no_album = True
            index += 1
        elif token == "--dry-run":
            dry_run = True
            index += 1
        elif token == "--album":
            album = _need(args, index, token, "archive")
            index += 2
        elif eq and eq[0] == "--album":
            album = eq[1]
            index += 1
        elif token == "--limit":
            limit = _int_value(_need(args, index, token, "archive"), token, "archive", 0)
            index += 2
        elif eq and eq[0] == "--limit":
            limit = _int_value(eq[1], "--limit", "archive", 0)
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"archive: unknown option {token}")
        else:
            keys.append(token)
            index += 1

    if dry_run:
        cfg["dryRun"] = True
    if limit is not None:
        cfg["limit"] = limit
    if album:
        cfg["mode"] = "archive_album"
        cfg["archiveAlbum"] = album
    else:
        cfg["mode"] = "archive_keys"
        cfg["keys"] = keys
        cfg["allowNoAlbum"] = allow_no_album
    return cfg


def _parse_delete(args: Sequence[str], prefix: str) -> dict[str, Any]:
    cfg: dict[str, Any] = {}
    titles: list[str] = []
    album_keys: list[str] = []
    keys: list[str] = []
    dry_run = False
    all_duplicates = False
    force = False

    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--album":
            titles.append(_need(args, index, token, prefix))
            index += 2
        elif eq and eq[0] == "--album":
            titles.append(eq[1])
            index += 1
        elif token == "--album-key":
            album_keys.append(_need(args, index, token, prefix))
            index += 2
        elif eq and eq[0] == "--album-key":
            album_keys.append(eq[1])
            index += 1
        elif token == "--dry-run":
            dry_run = True
            index += 1
        elif token == "--all-duplicates":
            all_duplicates = True
            index += 1
        elif token == "--force":
            force = True
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"{prefix}: unknown option {token}")
        else:
            keys.append(token)
            index += 1

    if titles or album_keys:
        if keys:
            _err(
                f"{prefix}: cannot mix --album/--album-key with positional photo "
                "mediaKeys (run photo delete and album delete separately)"
            )
        cfg["mode"] = "delete_album"
        if dry_run:
            cfg["dryRun"] = True
        cfg["extra"] = {
            "deleteAlbum": {
                "titles": titles,
                "albumKeys": album_keys,
                "dryRun": dry_run,
                "allDuplicates": all_duplicates,
                "force": force,
            }
        }
    else:
        if dry_run or all_duplicates or force:
            _err(
                f"{prefix}: --dry-run/--all-duplicates/--force are only valid "
                "with --album or --album-key"
            )
        if not keys:
            _err(
                f"usage: gphotos {prefix} <key1> [key2 ...] | "
                f"{prefix} --album NAME [--album-key KEY] [--dry-run] "
                "[--all-duplicates] [--force]"
            )
        cfg["mode"] = "trash_keys"
        cfg["keys"] = keys
    return cfg


def _parse_upload(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "upload"}
    options: dict[str, Any] = {"files": []}
    dry_run = False

    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--album":
            options["album"] = _need(args, index, token, "upload")
            index += 2
        elif eq and eq[0] == "--album":
            options["album"] = eq[1]
            index += 1
        elif token == "--archive":
            options["archive"] = True
            index += 1
        elif token == "--dry-run":
            dry_run = True
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"upload: unknown option {token}")
        else:
            options["files"].append(token)
            index += 1

    if not options["files"]:
        _err("usage: gphotos upload [--album NAME] [--archive] [--dry-run] <file...>")
    if dry_run:
        cfg["dryRun"] = True
    cfg["extra"] = {"upload": options}
    return cfg


def _parse_download(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "download"}
    options: dict[str, Any] = {"verifyExif": True}
    keys: list[str] = []
    dry_run = False

    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--album":
            options["album"] = _need(args, index, token, "download")
            index += 2
        elif eq and eq[0] == "--album":
            options["album"] = eq[1]
            index += 1
        elif token == "--album-key":
            options["albumKey"] = _need(args, index, token, "download")
            index += 2
        elif eq and eq[0] == "--album-key":
            options["albumKey"] = eq[1]
            index += 1
        elif token in ("--out", "-o"):
            options["outDir"] = _need(args, index, token, "download")
            index += 2
        elif eq and eq[0] == "--out":
            options["outDir"] = eq[1]
            index += 1
        elif token == "--limit":
            limit = _int_value(_need(args, index, token, "download"), token, "download", 0)
            options["limit"] = limit
            cfg["limit"] = limit
            index += 2
        elif eq and eq[0] == "--limit":
            limit = _int_value(eq[1], "--limit", "download", 0)
            options["limit"] = limit
            cfg["limit"] = limit
            index += 1
        elif token == "--overwrite":
            options["overwrite"] = True
            index += 1
        elif token == "--dry-run":
            dry_run = True
            options["dryRun"] = True
            index += 1
        elif token == "--no-exif-check":
            options["verifyExif"] = False
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"download: unknown option {token}")
        else:
            keys.append(token)
            index += 1

    if (options.get("album") or options.get("albumKey")) and keys:
        _err("download: cannot mix --album/--album-key with positional mediaKeys")
    if not options.get("album") and not options.get("albumKey") and not keys:
        _err(
            "usage: gphotos download --album NAME [--album-key KEY] [--out DIR] "
            "[--limit N] [--overwrite] [--dry-run] [--no-exif-check]\n"
            "       gphotos download <key1> [key2 ...] [--out DIR] [--overwrite] "
            "[--dry-run] [--no-exif-check]"
        )
    if dry_run:
        cfg["dryRun"] = True
    if keys:
        cfg["keys"] = keys
    cfg["extra"] = {"download": options}
    return cfg


def _replace_value(raw: str) -> bool:
    norm = str(raw).strip().lower()
    if norm == "yes":
        return True
    if norm == "no":
        return False
    _err(f"edit: --replace must be 'yes' or 'no', got {raw!r}")


def _apply_edit_value(edit_opts: dict[str, Any], flag: str, value: str) -> None:
    if flag == "--date":
        edit_opts["date"] = value
    elif flag == "--time":
        edit_opts["time"] = value
    elif flag == "--tz":
        edit_opts["tz"] = value
    elif flag == "--shift":
        edit_opts["shift"] = value
    elif flag in ("--location", "--loc"):
        edit_opts["location"] = value
    elif flag == "--pick":
        edit_opts["pick"] = _pick_value(value)
    elif flag == "--replace":
        edit_opts["replace"] = _replace_value(value)
    elif flag in ("--window-hours", "--max-hours"):
        edit_opts["windowHours"] = _positive_float(value, flag, "edit")


def _parse_edit(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "edit"}
    edit_opts: dict[str, Any] = {}
    keys: list[str] = []
    pos_values: list[str] = []
    dry_run = False
    sub: str | None = None
    rest = list(args)
    if rest and rest[0] in _EDIT_DESC_SUBCOMMANDS:
        _err(
            "edit: descriptions are managed by `gphotos describe` "
            '(e.g. `gphotos describe <key...> "text"`)'
        )
    if rest and rest[0] in EDIT_SUBCOMMANDS:
        sub = rest.pop(0)

    end_flags = False
    index = 0
    while index < len(rest):
        token = rest[index]
        eq = _split_eq(token)
        if end_flags:
            if _KEY_RE.match(token):
                keys.append(token)
            else:
                pos_values.append(token)
            index += 1
            continue

        if token == "--":
            end_flags = True
            index += 1
        elif token in _EDIT_REJECTED_DESC_FLAGS or (
            eq and eq[0] in _EDIT_REJECTED_DESC_FLAGS
        ):
            _err("edit: descriptions are managed by `gphotos describe`")
        elif token == "--dry-run":
            dry_run = True
            index += 1
        elif token in ("--rewrite-exif", "--write-gps"):
            # Deprecated: file-backed ExifTool rewrite is now the default and only mode.
            index += 1
        elif token == "--keep-old":
            edit_opts["replace"] = False
            edit_opts["keepOld"] = True
            index += 1
        elif token == "--force":
            edit_opts["force"] = True
            index += 1
        elif token == "--clear-location":
            edit_opts["clearLocation"] = True
            index += 1
        elif token == "--clear":
            if sub in ("location", "loc"):
                edit_opts["clearLocation"] = True
            else:
                _err(
                    "edit: --clear requires subcommand 'location' "
                    "(or use --clear-location)"
                )
            index += 1
        elif token == "--auto-location":
            edit_opts["autoLocation"] = True
            index += 1
        elif token == "--auto":
            if sub in ("location", "loc"):
                edit_opts["autoLocation"] = True
            else:
                _err(
                    "edit: --auto requires subcommand 'location' "
                    "(or use --auto-location)"
                )
            index += 1
        elif token == "--force-location":
            edit_opts["forceLocation"] = True
            index += 1
        elif token in _EDIT_VALUE_FLAGS:
            _apply_edit_value(edit_opts, token, _need(rest, index, token, "edit"))
            index += 2
        elif eq and eq[0] in _EDIT_VALUE_FLAGS:
            _apply_edit_value(edit_opts, eq[0], eq[1])
            index += 1
        elif token.startswith("-") and not (
            sub in ("date", "time", "datetime") and _SHIFT_RE.match(token)
        ):
            _err(f"edit: unknown option {token}")
        else:
            if _KEY_RE.match(token):
                keys.append(token)
            else:
                pos_values.append(token)
            index += 1

    if pos_values:
        joined = " ".join(pos_values)
        if (
            sub in ("location", "loc")
            and "location" not in edit_opts
            and not edit_opts.get("clearLocation")
        ):
            edit_opts["location"] = joined
        elif sub in ("date", "time", "datetime"):
            joined = joined.strip()
            if _SHIFT_RE.match(joined) and "shift" not in edit_opts:
                edit_opts["shift"] = joined
            elif _DATE_RE.match(joined) and "date" not in edit_opts:
                edit_opts["date"] = joined
            elif _TIME_RE.match(joined) and "time" not in edit_opts:
                edit_opts["time"] = joined
            else:
                _err(f"edit date: unrecognized positional value {joined!r}")
        else:
            _err(f"edit: unexpected positional argument(s): {' '.join(pos_values)}")

    if not keys:
        _err("edit: at least one mediaKey (AF1Qip...) is required")

    has_op = any(
        key in edit_opts
        for key in (
            "date",
            "time",
            "tz",
            "shift",
            "location",
            "clearLocation",
            "autoLocation",
            "force",
        )
    )
    if not has_op:
        _err(
            "edit: specify at least one of --date/--time/--tz/--shift, "
            "--location/--clear-location, --auto-location"
        )
    if edit_opts.get("location") is not None and edit_opts.get("clearLocation"):
        _err("edit: cannot combine --location with --clear-location")
    if edit_opts.get("autoLocation") and (
        edit_opts.get("location") is not None or edit_opts.get("clearLocation")
    ):
        _err("edit: cannot combine --auto-location with --location/--clear-location")

    cfg["keys"] = keys
    if dry_run:
        cfg["dryRun"] = True
    cfg["extra"] = {"edit": edit_opts}
    return cfg


def _parse_describe(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "describe"}
    desc_opts: dict[str, Any] = {}
    keys: list[str] = []
    pos_text: list[str] = []
    dry_run = False

    end_flags = False
    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if end_flags:
            if _KEY_RE.match(token):
                keys.append(token)
            else:
                pos_text.append(token)
            index += 1
            continue

        if token == "--":
            end_flags = True
            index += 1
        elif token in ("--text", "--description", "--desc", "--caption"):
            desc_opts["text"] = _need(args, index, token, "describe")
            index += 2
        elif eq and eq[0] in ("--text", "--description", "--desc", "--caption"):
            desc_opts["text"] = eq[1]
            index += 1
        elif token == "--append":
            desc_opts["append"] = True
            index += 1
        elif token == "--clear":
            desc_opts["clear"] = True
            index += 1
        elif token == "--dry-run":
            dry_run = True
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"describe: unknown option {token}")
        elif _KEY_RE.match(token):
            keys.append(token)
            index += 1
        else:
            pos_text.append(token)
            index += 1

    if pos_text and "text" not in desc_opts:
        desc_opts["text"] = " ".join(pos_text)
    elif pos_text and "text" in desc_opts:
        _err("describe: unexpected extra positional text alongside --text")

    if not keys:
        _err("describe: at least one mediaKey (AF1Qip...) is required")
    if desc_opts.get("clear") and ("text" in desc_opts or desc_opts.get("append")):
        _err("describe: cannot combine --clear with description text or --append")
    if not desc_opts.get("clear") and "text" not in desc_opts:
        _err("describe: specify description text or --clear")

    cfg["keys"] = keys
    if dry_run:
        cfg["dryRun"] = True
    cfg["extra"] = {"describe": desc_opts}
    return cfg


def _parse_unclassified(args: Sequence[str]) -> dict[str, Any]:
    cfg: dict[str, Any] = {"mode": "unclassified"}
    options: dict[str, Any] = {}
    index = 0
    while index < len(args):
        token = args[index]
        eq = _split_eq(token)
        if token == "--dry-run":
            options["dryRun"] = True
            cfg["dryRun"] = True
            index += 1
        elif token in ("--main-only", "--no-archived"):
            options["mainOnly"] = True
            index += 1
        elif token == "--archived-only":
            options["archivedOnly"] = True
            index += 1
        elif token == "--skip-meta":
            options["skipMeta"] = True
            index += 1
        elif token == "--archive":
            options["archive"] = True
            index += 1
        elif token in ("--album",):
            options["album"] = _need(args, index, token, "unclassified")
            index += 2
        elif token in ("--since", "--until"):
            options[token[2:]] = _need(args, index, token, "unclassified")
            index += 2
        elif token in ("--limit", "--days", "--batch-size"):
            minimum = 1 if token == "--batch-size" else 0
            value = _int_value(_need(args, index, token, "unclassified"), token, "unclassified", minimum)
            options["batchSize" if token == "--batch-size" else token[2:]] = value
            index += 2
        elif eq and eq[0] in ("--album", "--since", "--until"):
            options[eq[0][2:]] = eq[1]
            index += 1
        elif eq and eq[0] in ("--limit", "--days", "--batch-size"):
            minimum = 1 if eq[0] == "--batch-size" else 0
            value = _int_value(eq[1], eq[0], "unclassified", minimum)
            options["batchSize" if eq[0] == "--batch-size" else eq[0][2:]] = value
            index += 1
        elif token.startswith("-") and token != "-":
            _err(f"unclassified: unknown option {token}")
        else:
            _err(f"unclassified: unexpected argument {token}")

    if options.get("mainOnly") and options.get("archivedOnly"):
        _err("unclassified: cannot combine --main-only and --archived-only")
    cfg["extra"] = {"unclassified": options}
    return cfg


# ---------------------------------------------------------------------------
# top-level parsing
# ---------------------------------------------------------------------------


def parse_command(argv: Sequence[str] | None = None) -> Command:
    """Parse ``argv`` into a :class:`Command` (raises :class:`UsageError`)."""
    argv = list(sys.argv[1:] if argv is None else argv)
    state_arg, env_arg, global_space_arg, rest, action = _split_globals(argv)
    state_dir = config.resolve_state_dir(state_arg)
    env_file = config.resolve_env_file(state_dir, env_arg)
    env_space = _normalize_space_id(os.environ.get("GPHOTOS_SPACE_ID"))
    inherited_space = (
        _normalize_space_id(global_space_arg)
        if global_space_arg is not None
        else env_space
    )

    def _command(name: str, **kwargs: Any) -> Command:
        return Command(name=name, state_dir=state_dir, env_file=env_file, **kwargs)

    if action == "version":
        return _command("version")
    if action == "help":
        return _command("help")
    if not rest:
        return _command("help")

    name = rest[0]
    args = rest[1:]
    if name in ("help", "-h", "--help") or (args and args[0] in ("-h", "--help")):
        return _command("help")

    if name == "launch":
        launch_cfg, id_only = _parse_launch(args)
        return _command(
            "launch",
            run_cfg=launch_cfg,
            needs_browser=True,
            cmd_name="launch",
            id_only=id_only,
        )
    if name == "close":
        close_cfg, lock_space = _parse_close(args, inherited_space)
        return _command(
            "close",
            run_cfg=close_cfg,
            needs_browser=True,
            cmd_name="close",
            space_id=lock_space,
        )
    if name == "status":
        status_cfg, needs_browser = _parse_status(args)
        return _command(
            "status",
            run_cfg=status_cfg,
            needs_browser=needs_browser,
            cmd_name="status",
        )

    def _browser_cmd(
        cmd_key: str,
        parser: Any,
        *,
        cmd_name: str | None = None,
        monitor_mode: bool = False,
    ) -> Command:
        sub_space, clean_args = _extract_space_flag(args, cmd_name or cmd_key)
        effective_space = (
            _normalize_space_id(sub_space)
            if sub_space is not None
            else inherited_space
        )
        run_cfg = parser(clean_args)
        if effective_space is not None:
            run_cfg["spaceId"] = effective_space
        return _command(
            cmd_key,
            run_cfg=run_cfg,
            needs_browser=True,
            cmd_name=cmd_name or cmd_key,
            monitor_mode=monitor_mode,
            space_id=effective_space,
        )

    if name == "monitor":
        return _browser_cmd(
            "monitor",
            lambda a: _parse_scan(a, "monitor"),
            cmd_name="monitor",
            monitor_mode=True,
        )
    if name == "scan":
        return _browser_cmd("scan", lambda a: _parse_scan(a, "scan"), cmd_name="scan")
    if name in ("metadata", "meta", "info"):
        return _browser_cmd("metadata", _parse_metadata, cmd_name=name)
    if name == "trip":
        return _command(
            "trip",
            run_cfg=_parse_trip(args),
            needs_browser=False,
            cmd_name="trip",
        )
    if name == "thumbs":
        return _browser_cmd("thumbs", _parse_thumbs, cmd_name="thumbs")
    if name == "classify":
        return _command("classify", delegate="classify", args=args)
    if name == "rate":
        return _command("rate", delegate="rate", args=args)
    if name in ("put", "apply"):
        return _browser_cmd("put", lambda a: _parse_put(a, name), cmd_name=name)
    if name == "take":
        return _browser_cmd("take", lambda a: _parse_take(a, name), cmd_name=name)
    if name == "archive":
        return _browser_cmd("archive", _parse_archive, cmd_name="archive")
    if name in ("delete", "trash"):
        return _browser_cmd("delete", lambda a: _parse_delete(a, name), cmd_name=name)
    if name == "ignore":
        if not args:
            _err("usage: gphotos ignore <mediaKey> [reason]")
        if len(args) > 2:
            _err(f"ignore: unexpected argument(s): {' '.join(args[2:])}")
        return _command("ignore", args=[args[0], args[1] if len(args) > 1 else "not_lab"])
    if name == "upload":
        return _browser_cmd("upload", _parse_upload, cmd_name="upload")
    if name == "download":
        return _browser_cmd("download", _parse_download, cmd_name="download")
    if name == "edit":
        return _browser_cmd("edit", _parse_edit, cmd_name="edit")
    if name == "describe":
        return _browser_cmd("describe", _parse_describe, cmd_name="describe")
    if name == "unclassified":
        return _browser_cmd("unclassified", _parse_unclassified, cmd_name="unclassified")

    _err(f"unknown subcommand: {name}")
    raise AssertionError("unreachable")  # pragma: no cover


# ---------------------------------------------------------------------------
# dispatch
# ---------------------------------------------------------------------------


def _delegate(command: Command) -> int:
    module = importlib.import_module(f".{command.delegate}", __package__)
    if command.delegate == "classify":
        handler = module.run_classify
        result = handler(
            command.args,
            state_dir=command.state_dir,
            env_file=command.env_file,
        )
    else:
        handler = module.run_rate
        result = handler(command.args, state_dir=command.state_dir)
    return int(result or 0)


def _run(argv: Sequence[str]) -> int:
    command = parse_command(argv)

    if command.name == "version":
        print(f"gphotos-cli {__version__}")
        return 0
    if command.name == "help":
        print(USAGE.rstrip())
        return 0

    if command.name == "ignore":
        key, reason = command.args
        result = lock.record_ignore(
            config.resolve_ignored_file(command.state_dir),
            command.state_dir / ".gphotos_ignored.lock",
            key,
            reason,
        )
        print(json.dumps(result, ensure_ascii=False))
        return 0

    if command.delegate:
        return _delegate(command)

    if command.env_file.is_file():
        config.apply_proxy_env(config.load_dotenv(command.env_file))

    rc, raw_output, result = bridge.run_js(
        command.run_cfg or {},
        state_dir=command.state_dir,
        needs_browser=command.needs_browser,
        cmd_name=command.cmd_name or command.name,
    )

    if command.monitor_mode:
        print(monitor.format_monitor_output(rc, raw_output))
        return 0

    if command.id_only and isinstance(result, dict) and result.get("space_id") is not None:
        print(result["space_id"])
        return rc

    payload = bridge.extract_result_payload(raw_output)
    if payload is not None:
        print(payload)
        return rc

    tail = "\n".join(raw_output.splitlines()[-20:])
    if tail:
        print(tail, file=sys.stderr)
    return rc or 1


def _sanitize_foreign_sys_path() -> None:
    """Remove foreign site-packages injected via PYTHONPATH from another Python venv."""
    import os

    raw = os.environ.get("PYTHONPATH", "")
    if not raw:
        return
    own_prefix = os.path.realpath(sys.prefix)
    injected = {os.path.realpath(p) for p in raw.split(os.pathsep) if p}
    cleaned: list[str] = []
    for entry in sys.path:
        real = os.path.realpath(entry) if entry else ""
        if (
            real in injected
            and ("site-packages" in real or "dist-packages" in real)
            and not real.startswith(own_prefix + os.sep)
        ):
            continue
        cleaned.append(entry)
    sys.path[:] = cleaned


def main(argv: list[str] | None = None) -> None:
    """CLI entry point; exits non-zero via :class:`SystemExit`."""
    _sanitize_foreign_sys_path()
    args = list(sys.argv[1:] if argv is None else argv)
    try:
        rc = _run(args)
    except UsageError as exc:
        print(f"gphotos: {exc}", file=sys.stderr)
        rc = 2
    if rc:
        raise SystemExit(rc)


if __name__ == "__main__":  # pragma: no cover
    main()
