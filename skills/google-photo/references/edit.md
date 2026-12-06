# edit — date, location, description, EXIF

`gphotos edit` changes a photo's date/time, GPS location, or description. It also
rewrites EXIF through a re-upload pipeline and backfills missing GPS from nearby
photos.

```bash
gphotos edit <key...> [date/time options] [location options] [description options]
gphotos edit location --auto <key...>
gphotos edit --auto-location <key...>
```

Multiple edit kinds can be combined in one call, except the mutually exclusive
pairs listed below.

## Date and time

```bash
gphotos edit date <key> --date 2025.10.01 --time 14:30
gphotos edit date <key> --date 2025-10-01 --time 14:30:00 --tz +09:00
gphotos edit date <key> --shift +1h
gphotos edit <key...> --date 2025.10.01 --time 09:00 --tz auto
```

| Option | Meaning |
| --- | --- |
| `--date YYYY.MM.DD` | New date (dots or dashes accepted). |
| `--time HH:MM[:SS]` | New wall-clock time. |
| `--tz auto\|keep\|IANA\|±HH:MM` | Timezone for the new timestamp. `auto` uses the photo's location timezone, `keep` preserves the existing offset. |
| `--shift ±N[s\|m\|h\|d]` | Shift the existing timestamp instead of setting it. |

Changing only the date keeps the time of day; changing only the time keeps the
date. `--tz auto` is the default and is what keeps a trip photo's local time
correct after travel.

## Location

```bash
gphotos edit location <key> "Tokyo Tower"
gphotos edit location <key> --pick 2
gphotos edit location <key> --clear-location
gphotos edit --location "<lat>,<lon>" <key>
```

| Option | Meaning |
| --- | --- |
| positional query | Place name or `lat,lon`. |
| `--pick N` | Choose the Nth search result. |
| `--clear-location` | Remove GPS. |
| `--write-gps` | With `--rewrite-exif`, write GPS into the EXIF too. |

Camera-written GPS cannot always be edited in the web UI; use `--rewrite-exif`
when Google Photos shows the location as locked.

## Automatic location backfill

Photos often arrive without GPS (screenshots, imports, edits). `--auto` fills
them from the nearest geotagged photo in time:

```bash
gphotos edit location --auto <key...>
gphotos edit --auto-location --window-hours 8 <key...>
gphotos edit --auto-location --window-hours 12 --dry-run <key...>
gphotos edit --auto-location --force-location <key...>
```

| Option | Meaning |
| --- | --- |
| `--auto-location` | Shortcut for `edit location --auto`. |
| `--auto` | Auto mode on the `edit location` subcommand. |
| `--window-hours N` | Search ±N hours around each photo; default 8, or config `backfillMaxHours`. |
| `--max-hours N` | Legacy alias for the same window. |
| `--force-location` | Also overwrite photos that already have GPS. |
| `--dry-run` | Plan only; report `would_backfill` without writing. |

Algorithm:

1. Split targets into those that already have GPS and those that do not
   (unless `--force-location`).
2. Fetch the timestamp span of the targets, padded by `windowHours` on both
   sides.
3. Collect GPS anchors in that span from the surrounding timeline.
4. For each target, pick the nearest anchor in time within the window.
5. Write that anchor's coordinates and report the result.

Per-item status in `autoLocation.status`:

| Status | Meaning |
| --- | --- |
| `backfilled` | Coordinates written. |
| `would_backfill` | Dry run; coordinates would be written. |
| `skipped_has_gps` | Photo already had GPS (no `--force-location`). |
| `no_anchor_within_window` | No geotagged photo close enough in time. |
| `no_timestamp` | Photo has no usable capture time. |
| `pending` / `error` | Write in progress or failed. |

The run summary counts each status and lists the anchor used per key. Nothing
is written unless a target has both a timestamp and an in-window anchor.

## Description

```bash
gphotos edit description <key> "Sunset over the bay"
gphotos edit description <key> " — day 2" --append
gphotos edit description <key> --clear-description
```

Aliases: `--desc`, `--caption`, `--text`, and the subcommand names `desc` /
`caption`. `--append` adds to the existing text; `--clear-description` empties
it.

## EXIF rewrite pipeline

Google Photos does not always read date/location from EXIF, and its web editor
does not rewrite the original file. `--rewrite-exif` fixes the actual bytes:

```bash
gphotos edit <key...> --date 2025.10.01 --time 14:30 \
  --rewrite-exif --keep-old
```

Steps:

1. Download the original(s).
2. Rewrite EXIF timestamps (and GPS with `--write-gps`) with ExifTool.
3. Re-upload the rewritten file.
4. Restore description, albums, and other metadata onto the new item.
5. Verify the restored state.
6. Move the old item to Trash, unless `--keep-old` is given.

Requires ExifTool. `--keep-old` leaves the original in place; `--force` is
accepted for scripted retries but is not normally needed. The pipeline can be
slow for large batches and stops that item on the first failed step.

## Output

Per photo, the JSON result includes the applied changes and a verification flag.
Auto-location adds:

```json
"autoLocation": {
  "status": "backfilled",
  "windowHours": 8,
  "anchorKey": "<mediaKey>",
  "anchorDeltaMinutes": -37,
  "lat": 35.6586,
  "lon": 139.7454
}
```

and the run summary contains `backfilled`, `wouldBackfill`, `skippedHasGps`,
`noAnchor`, `noTimestamp`, and `failed` counts.

## Mutual exclusions

- `--auto-location` cannot be combined with `--location` or `--clear-location`.
- `--location` and `--clear-location` are exclusive.
- `--description` and `--clear-description` are exclusive.
- `--keep-old`, `--write-gps`, and `--force` require `--rewrite-exif`.
- Videos cannot be edited this way.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `no anchor within window` | Widen `--window-hours`, or add GPS to a nearby photo first. |
| Location still shows as locked | Use `--rewrite-exif --write-gps`. |
| Time off by hours after travel | Set `--tz auto` (or an explicit offset) when changing the date. |
| EXIF rewrite fails | Install ExifTool; re-run with `--keep-old` to avoid losing the original. |
