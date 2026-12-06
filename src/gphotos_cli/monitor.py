"""Deterministic cron-friendly rendering of a 3D monitor scan.

The output is a small protocol consumed by schedulers/humans:

* ``STATUS: IDLE`` — nothing to do.
* ``STATUS: ERROR`` + ``ERR: ...`` — the scan itself failed.
* ``STATUS: ACTION_NEEDED`` followed by ``TRIP_STATE:``, ``KEPT_COUNT:``,
  ``UNARCHIVED:``, ``PENDING:`` and ``META_ERRORS:`` lines.
"""

from __future__ import annotations

import json
import re
from typing import Any

__all__ = ["format_monitor_output"]

_RESULT_RE = re.compile(r"^RESULT_JSON (\{.*\})$", re.M)
_TIMEOUT_RE = re.compile(r"\(\d+ms\)")


def _error_output(rc: int, raw: str) -> str:
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    err_line = next(
        (
            line
            for line in reversed(lines)
            if "Error:" in line or "未登录" in line or "失败" in line
        ),
        lines[-1] if lines else f"rc={rc}",
    )
    err_norm = _TIMEOUT_RE.sub("(timeout)", err_line)[:200]
    return f"STATUS: ERROR\nERR: {err_norm}"


def _format_pending(item: dict[str, Any]) -> str:
    if item.get("locationName"):
        loc = item["locationName"]
    elif item.get("lat") is not None:
        loc = f"{item['lat']:.4f},{item['lng']:.4f}"
    else:
        loc = "NO_GPS"

    resident = item.get("residentArea") or (
        "no" if item.get("lat") is not None else "unknown"
    )
    trip_album = (item.get("tripPlan") or {}).get("album") or "NONE"

    backfill = item.get("locationBackfill") or {}
    if backfill.get("inferredLocationName"):
        backfill_loc = backfill["inferredLocationName"]
    elif backfill.get("inferredLat") is not None:
        backfill_loc = f"{backfill.get('inferredLat'):.4f},{backfill.get('inferredLng'):.4f}"
    else:
        backfill_loc = "loc"
    if backfill.get("status") == "backfill":
        backfill_str = f"{backfill_loc}({backfill.get('deltaMinutes')}m)"
    else:
        backfill_str = "-"

    return "PENDING: {} | {} | {} | loc={} | resident={} | trip={} | backfill={} | albums={}".format(
        item["key"],
        item.get("name"),
        item.get("when"),
        loc,
        resident,
        trip_album,
        backfill_str,
        ",".join(item.get("albums") or []),
    )


def format_monitor_output(rc: int, raw_output: str) -> str:
    """Render monitor protocol text (no trailing newline)."""
    raw = raw_output or ""
    hits = _RESULT_RE.findall(raw)
    if rc != 0 or not hits:
        return _error_output(rc, raw)

    try:
        result = json.loads(hits[-1])
    except (TypeError, ValueError):
        return _error_output(rc, raw)
    if not isinstance(result, dict):
        return _error_output(rc, raw)

    pending = sorted(
        result.get("pending") or [],
        key=lambda item: (item.get("ts") or 0, item.get("key") or ""),
    )
    unarchived = sorted(result.get("unarchived") or [], key=lambda item: item.get("key") or "")
    kept = result.get("kept") or []
    try:
        meta_errors = int(result.get("metaErrors") or 0)
    except (TypeError, ValueError):
        meta_errors = 0

    if not pending and not unarchived and meta_errors == 0:
        return "STATUS: IDLE"

    lines = ["STATUS: ACTION_NEEDED"]
    trip_state = result.get("tripState") or {}
    if trip_state.get("albumTitle"):
        lines.append(f"TRIP_STATE: {trip_state['albumTitle']}")
    if kept:
        lines.append(f"KEPT_COUNT: {len(kept)}")
    for item in unarchived:
        lines.append(
            "UNARCHIVED: {} | {} | {} | rating={} | albums={}".format(
                item.get("key"),
                item.get("name"),
                item.get("when"),
                item.get("rating"),
                ",".join(item.get("albums") or []),
            )
        )
    for item in pending:
        lines.append(_format_pending(item))
    if meta_errors:
        lines.append(f"META_ERRORS: {meta_errors}")
    return "\n".join(lines)
