#!/usr/bin/env python3
"""导出 Apple Photos 用户相册 + 每个成员的（文件名, 拍摄时间, GPS）只读快照。

用法:
    python3 export_apple_albums.py [-o OUT.json] [--db Photos.sqlite]

只读打开（immutable=1），不需要 AppleScript / 自动化权限。
环境变量: APPLE_PHOTOS_DB, APPLE_ALBUMS_OUT
"""
import argparse
import datetime
import json
import os
import sqlite3
from pathlib import Path

DEFAULT_DB = os.path.expanduser(
    os.environ.get("APPLE_PHOTOS_DB", "~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite")
)
DEFAULT_OUT = os.path.expanduser(
    os.environ.get("APPLE_ALBUMS_OUT", "~/.cache/gphotos/realign/apple_albums.json")
)


def export(db_path: str, out_path: str) -> dict:
    con = sqlite3.connect(f"file:{db_path}?immutable=1", uri=True)
    con.row_factory = sqlite3.Row
    cur = con.cursor()

    cols = {r["name"] for r in cur.execute("PRAGMA table_info(ZASSET)")}
    has_trash = "ZTRASHEDSTATE" in cols

    # 用户相册 = ZKIND 2；ZKIND 4000 是年份文件夹，不要混进来。
    albums = {}
    for r in cur.execute(
        "SELECT Z_PK, ZTITLE FROM ZGENERICALBUM WHERE ZKIND = 2 AND COALESCE(ZTRASHEDSTATE,0) = 0"
    ):
        if not (r["ZTITLE"] or "").strip():
            continue
        albums[r["Z_PK"]] = {"pk": r["Z_PK"], "title": r["ZTITLE"], "members": []}

    sql = """
    SELECT m.Z_34ALBUMS AS album_pk,
           COALESCE(a.ZORIGINALFILENAME, s.ZFILENAME) AS filename,
           s.ZDATECREATED AS created,
           s.ZLATITUDE AS lat,
           s.ZLONGITUDE AS lng
    FROM Z_34ASSETS m
    JOIN ZASSET s ON s.Z_PK = m.Z_3ASSETS
    LEFT JOIN ZADDITIONALASSETATTRIBUTES a ON a.ZASSET = s.Z_PK
            {trash_filter}
    """.format(trash_filter="WHERE COALESCE(s.ZTRASHEDSTATE,0) = 0" if has_trash else "")

    n = 0
    for r in cur.execute(sql):
        alb = albums.get(r["album_pk"])
        if not alb:
            continue
        ts = None
        if r["created"] is not None:
            # Core Data 时间戳基于 2001-01-01，单位秒
            ts = int(round((r["created"] + 978307200) * 1000))
        alb["members"].append(
            {"name": r["filename"], "ts": ts, "lat": r["lat"], "lng": r["lng"]}
        )
        n += 1

    out = {
        "source": db_path,
        "exportedAt": datetime.datetime.now().astimezone().isoformat(),
        "albums": sorted(albums.values(), key=lambda a: a["title"]),
        "members": n,
    }
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    Path(out_path).write_text(json.dumps(out, ensure_ascii=False))
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", default=DEFAULT_DB)
    ap.add_argument("-o", "--out", default=DEFAULT_OUT)
    a = ap.parse_args()
    out = export(a.db, a.out)
    print(f"albums={len(out['albums'])} members={out['members']} -> {a.out}")


if __name__ == "__main__":
    main()
