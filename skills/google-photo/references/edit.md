# edit & describe — file-backed date/location/MotionPhoto and UI descriptions

`gphotos edit` modifies a photo's date/time, timezone, and GPS location **strictly
through the original file** (download → ExifTool rewrite → MotionPhoto mux for
Live Photos → re-upload → verify via `fDcn4b` → restore albums/description/favorite/archive
→ optionally trash old copy). It **never** calls Google Photos' web UI date or
location editors.

`gphotos describe` is the dedicated command for Google Photos item descriptions
(which are server-side only and not populated from EXIF).

```bash
gphotos edit <key...> [date/time options] [location options] [--replace yes|no]
gphotos edit location --auto <key...>
gphotos edit --auto-location <key...>
gphotos describe <key...> "text" [--append] [--dry-run]
gphotos describe <key...> --clear [--dry-run]
```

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
date. Location-derived timezone (`auto`) is used by default when no explicit
offset is passed.

## Location

Place names are resolved read-only via OpenStreetMap Nominatim (or parsed directly
from `lat,lng` coordinates) and written into EXIF GPS tags (`--pick N` selects
candidate N).

```bash
gphotos edit location <key> "Tokyo Tower"
gphotos edit location <key> "Tokyo Tower" --pick 2
gphotos edit location <key> --clear-location
gphotos edit --location "<lat>,<lon>" <key>
```

| Option | Meaning |
| --- | --- |
| positional query | Place name or `lat,lon`. |
| `--pick N` | Choose the Nth Nominatim search candidate (default 1). |
| `--clear-location` | Remove GPS tags (`-GPS:All=`, `-XMP:GPSLatitude=`, `-XMP:GPSLongitude=`). |

## Live Photos and MotionPhotos

When a target downloads as an Apple Live Photo ZIP (`.heic`/`.jpg` + `.mov`) or
an existing Google/Samsung MotionPhoto:

1. ExifTool rewrites date/tz/GPS on the standalone primary image **first** (never
   on an already-muxed container).
2. A pure-JS muxer injects `GCamera:MotionPhoto` + `Container:Directory` XMP on
   the primary image, appends the original `.mov` + Samsung `SEFD/SEFT` (HEIC
   `mpvd` after `mdat`, or JPEG `SEFH/SEFT`) with zero video transcoding.
3. A container validator asserts `[ftyp][...][mdat][mpvd]` (HEIC) or JPEG `SEFT`
   before upload.

Standalone videos (`.mov`/`.mp4`) are rejected with `UNSUPPORTED_MEDIA_TYPE`.

## Replacement policy (`--replace`)

- `--replace yes` (default): moves the old item to Trash **only after**
  `fDcn4b` confirms date/tz/location, albums, favorite, archive, and preserved
  description on the new item.
- `--replace no` (or legacy `--keep-old`): keeps both the old and new items.
- `--force`: rewrites and re-uploads even when EXIF and `fDcn4b` already match.

## Automatic location backfill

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

Per-item status in `autoLocation.status`: `backfilled`, `would_backfill`,
`skipped_has_gps`, `no_anchor_within_window`, `no_timestamp`, or `error`.

## Item descriptions (`gphotos describe`)

```bash
gphotos describe <key> "Sunset over the bay"
gphotos describe <key> " — day 2" --append
gphotos describe <key> --clear
```

## Mutual exclusions

- `--auto-location` cannot be combined with `--location` or `--clear-location`.
- `--location` and `--clear-location` are exclusive.
- Description edits are rejected on `gphotos edit`; use `gphotos describe`.
- Standalone videos cannot be edited with `gphotos edit`.
