#!/usr/bin/env python3
"""把 Apple 相册成员匹配到 Google 照片 key，算出还需要补加进相册的照片。

匹配规则（必须两条一起用，单靠文件名会误配）:
  文件名相同 且 ( |google.ts - apple.ts| <= 48h  或  GPS 距离 <= 800m )
原因：iPhone 计数器（IMG_xxxx）跨年会复用，同名不同图很常见。

用法:
    python3 build_plan.py [-d DATA_DIR]
输入:  DATA_DIR/apple_albums.json, DATA_DIR/google_library.json
输出:  DATA_DIR/realign_plan.json
"""
import argparse
import json
import math
import os
from collections import defaultdict
from pathlib import Path

TS_TOL = 48 * 3600 * 1000
GPS_TOL = 800.0


def norm(name: str) -> str:
    return (name or "").strip().upper()


def dist(lat1, lng1, lat2, lng2) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def build(data_dir: Path) -> dict:
    apple = json.loads((data_dir / "apple_albums.json").read_text())
    goog = json.loads((data_dir / "google_library.json").read_text())

    by_name = defaultdict(list)
    for it in goog["items"]:
        if it.get("name"):
            by_name[norm(it["name"])].append(it)

    plans, unmatched = [], []
    skipped_same_name = 0
    for alb in apple["albums"]:
        title = alb["title"]
        to_add, matched, already = {}, 0, 0
        for m in alb["members"]:
            cands = by_name.get(norm(m["name"]), [])
            if not cands:
                continue
            best = None
            for c in cands:
                same_time = m.get("ts") and c.get("ts") and abs(c["ts"] - m["ts"]) <= TS_TOL
                same_place = (
                    m.get("lat") is not None
                    and m.get("lng") is not None
                    and c.get("lat") is not None
                    and c.get("lng") is not None
                    and dist(m["lat"], m["lng"], c["lat"], c["lng"]) <= GPS_TOL
                )
                if not (same_time or same_place):
                    continue
                d = abs((c.get("ts") or 0) - (m.get("ts") or 0))
                if best is None or d < best[0]:
                    best = (d, c)
            if best is None:
                skipped_same_name += 1
                continue
            c = best[1]
            matched += 1
            if title in (c.get("albums") or []):
                already += 1
            else:
                to_add[c["key"]] = {"key": c["key"], "name": c.get("name"), "ts": c.get("ts")}
        if matched == 0:
            unmatched.append({"album": title, "members": len(alb["members"])})
            continue
        if to_add:
            plans.append(
                {
                    "album": title,
                    "appleMembers": len(alb["members"]),
                    "matched": matched,
                    "already": already,
                    "toAdd": len(to_add),
                    "keys": sorted(to_add.values(), key=lambda x: x["ts"] or 0),
                }
            )

    plans.sort(key=lambda p: -p["toAdd"])
    out = {
        "appleMembers": apple["members"],
        "googleItems": len(goog["items"]),
        "googleGeneratedAt": goog.get("generatedAt"),
        "albumsToFix": len(plans),
        "totalToAdd": sum(p["toAdd"] for p in plans),
        "skippedSameName": skipped_same_name,
        "unmatchedAlbums": unmatched,
        "plans": plans,
    }
    (data_dir / "realign_plan.json").write_text(json.dumps(out, ensure_ascii=False, indent=1))
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("-d", "--data-dir", default=os.environ.get("GP_DATA_DIR", os.path.expanduser("~/.cache/gphotos/realign")))
    a = ap.parse_args()
    out = build(Path(a.data_dir))
    print(f"google={out['googleItems']} albumsToFix={out['albumsToFix']} totalToAdd={out['totalToAdd']} unmatched={len(out['unmatchedAlbums'])}")
    for p in out["plans"][:20]:
        print(f"  {p['album']}: toAdd={p['toAdd']} (matched={p['matched']} already={p['already']})")


if __name__ == "__main__":
    main()
