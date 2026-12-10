# Edit metadata: file-backed time and location; describe is separate

Status: **Accepted** — verified via live Google Photos uploads on 2026-12-10.

Scope:

- `gphotos edit` — date/time and location only, file-backed (including Apple Live Photos packaged as Motion Photos).
- `gphotos describe` — Google Photos item description only, UI-backed.

## Context

A Google Photos item has two independent metadata layers:

1. **Item record** — the fields Google Photos serves, searches, and groups by:
   Date taken, location, description. The web UI edits this layer in place.
2. **Original file bytes** — the EXIF embedded in the downloaded original:
   `DateTimeOriginal`, `OffsetTimeOriginal`, GPS, `ImageDescription`.

`gphotos download` exposes the split: a UI edit to date or location produces
`DATETIME_MISMATCH_WITH_GPHOTOS` or `MANUAL_LOCATION_NOT_IN_EXIF` because the
file still carries the old values.

## Problem

UI edits to **time** and **location** change only the item record. A later
download, archive, or import gets the old EXIF, so the edit is effectively lost
outside Google Photos.

Description has a different problem: **verified with a live upload on
2026-12-10** — writing `EXIF:ImageDescription`, `XMP:Description`, and
`IPTC:Caption-Abstract` into a JPEG does **not** populate the Google Photos item
description (`fDcn4b` returns `description: ""`, and the Info panel's
`textarea[aria-label="Description"]` stays empty with placeholder
`"Add a description"`). Google Photos instead displays the embedded text under the
read-only `"Other"` section of the Info panel (while keeping the EXIF/XMP/IPTC
tags intact on download). That confirms why `describe` must be UI-backed and
separate from `edit`.

## Decision

### `edit` — time and location only, file-backed

1. **Prohibit UI writes to date/time and location.** No code path may use the
   web UI to set Date taken, timezone, or location.
2. Any `edit` uses the ExifTool path: download → rewrite EXIF → upload as a new
   item → verify → restore non-time/location metadata → optionally trash the
   old item.
3. Google Photos must parse the new date/timezone/location from the uploaded
   file. If it does not, report the mismatch and keep the old item; do not
   repair it through the UI.
4. `--replace yes|no` is required and has no default:
   - `yes`: after full verification, move the old item to Trash.
   - `no`: keep the old item (the new item is an additional copy).
5. The media key always changes. Google Photos has no in-place way to replace
   an item's original bytes.
6. Description is **preserved, not edited**: `edit` restores the old item's
   description onto the new item (description is not a time/location write),
   but rejects `--description`/`--clear-description` with a hint to use
   `gphotos describe`. Without this preservation, a date/location edit would
   silently drop the description.

### `describe` — description only, item-backed

1. `describe` sets, appends, or clears the Google Photos item description
   through the UI. It does not download, rewrite, or upload.
2. It keeps the media key and does not touch the EXIF. The file's
   `ImageDescription` is not updated; a later download will not carry the new
   description.
3. It accepts one photo or many; it does not accept `--replace`.
4. It works for photos and, where the UI dialog exists, videos.

### Format coverage and Live Photo / Motion Photo handling

1. **Static images** (`jpeg`, `heic`, `png`, `webp`, `tiff`): supported via ExifTool rewrite + re-upload.
2. **Apple Live Photos** (downloaded ZIP containing primary `HEIC`/`JPEG` + companion `.mov`/`.mp4`):
   **supported** by packaging the primary image and companion video into a single **Motion Photo** container matching the `#1` (`HEIC + mpvd`) / `#4` (`JPEG + SEFH/SEFT`) layout below, with `livePhotoToMotion: true` recorded in the JSON output. Note: Google Photos replaces the dual-file Apple Live Photo ZIP with a single Motion Photo container (playing as a motion photo in Google Photos).
3. **Already-muxed Motion Photos** (`HEIC` with trailing `mpvd` box or `JPEG` with `SEFH/SEFT` footer):
   strip/extract the primary image and embedded video first, rewrite EXIF/XMP on the primary image alone, then re-mux and validate before upload (never run `exiftool` on an already-muxed HEIC `mpvd` file).
4. **Standalone videos** (`.mov`, `.mp4`, etc. without a still primary image):
   **unsupported** for `gphotos edit` (`UNSUPPORTED_MEDIA_TYPE`). Because UI time/location writes are prohibited, standalone videos have no ExifTool round-trip in `edit`; `gphotos describe` still works for videos where the UI description box exists.

#### Empirical verification: Live Photo / Motion Photo packaging (2026-12-10)

Live uploads in album `2026.12.10` (starting from an iPhone Live Photo `IMG_4523.heic` 4284×5712 + `IMG_4523.mov` 1440×1920) established the following facts:

1. **Uploading `.heic` + `.mov` as separate files** via Google Photos web upload does **not** re-pair them as a Live Photo; Google Photos stores two independent items (one still photo, one video).
2. **Seven Motion Photo container variants** were uploaded and inspected (`fDcn4b` flags + web album & detail playback):

| # | Variant | Container / Trailer | Album & Detail Result | `fDcn4b` flag `15` |
|---|---|---|---|---|
| 1 | `IMG_4523_mp.heic` | `ftyp → meta → mdat → mpvd` (HEIC + **raw `.mov`** + `Item:Padding="8"` + Samsung `SEFD/SEFT`) | **Plays normally** (4284×5712 still + 1440×1920 motion) | `true` |
| 2 | `IMG_4523_mp4.heic` | `ftyp → meta → mpvd → mdat` (HEIC + HEVC MP4) | **Broken square / `⚠️` (wrong resolution)** | `true` |
| 3 | `IMG_4523_heic_h264.heic` | `ftyp → meta → mpvd → mdat` (HEIC + H.264 MP4) | **Broken square / `⚠️` (wrong resolution)** | `true` |
| 4 | `IMG_4523_jpg_h264.jpg` | JPEG + `Item:Padding="24"` + H.264 MP4 + Samsung `SEFH/SEFT` | **Plays normally** (1308×1744 motion) | `true` |
| 5 | `IMG_4523_spec.MP.jpg` | Pure Google Spec JPEG (no `Item:Padding`, no `SEFH/SEFT`) | **Not motion in album** | `false` |
| 6 | `IMG_4523_spec.MP.heic` | Pure Google Spec HEIC (`ftyp → meta → mdat → mpvd`, H.264 MP4, no `SEFD/SEFT`) | Plays, but requires lossy `ffmpeg` transcode | `false` |
| 7 | `IMG_4523_fs.MP.jpg` | Pure Google Spec JPEG (`yuv420p` + `faststart`, no `SEFH/SEFT`) | **Not motion in album** | `false` |

**Golden specification adopted (matching #1 for HEIC, #4 for JPEG):**
- **Zero video transcoding** (`ffmpeg` is not required): mux the original companion `.mov`/`.mp4` bytes directly.
- **Strict order invariant**: write target EXIF (date/time/tz/GPS) and Motion Photo XMP (`GCamera:MotionPhoto="1"`, `GCamera:MotionPhotoVersion="1"`, `GCamera:MotionPhotoPresentationTimestampUs` from QuickTime `StillImageTime` track, and `Container:Directory` with `Primary` `Padding="8"` for HEIC or `"24"` for JPEG) onto the **primary image only**. Append the `mpvd` box (`[videoBytes][sefd + SEFH/SEFT]`) for HEIC—or the Samsung `MotionPhoto_Data` + `videoBytes` + `MotionPhoto_Version` + `SEFH/SEFT` footer for JPEG—**after** `exiftool` finishes.
- **Never run `exiftool` after muxing** (that is what moved `mpvd` before `mdat` in #2 and #3 and broke Google Photos thumbnail/motion decoding).
- **Pre-upload layout validation**: scan top-level ISOBMFF boxes on muxed HEIC and assert `boxes[0].type === "ftyp"`, valid box length sum to EOF, and the final two boxes are `mdat` followed by `mpvd` (`... → mdat → mpvd`); on muxed JPEG assert `FF D8 FF` header and trailing `SEFT` marker.

## CLI contract (proposed)

```text
# time / location: file-backed, replacement choice required
gphotos edit <key...> --date 2024-05-01 --replace yes
gphotos edit <key...> --location "Kyoto Station" --replace no
gphotos edit <key...> --clear-location --replace yes
gphotos edit <key...> --auto-location --replace no

# description: item-only, no replacement
gphotos describe <key...> "Sunset over the bay"
gphotos describe <key...> " — day 2" --append
gphotos describe <key...> --clear
```

- `edit` requires at least one of `--date`/`--time`/`--tz`/`--shift`,
  `--location`/`--clear-location`, or `--auto-location`.
- `edit` requires `--replace yes|no`; only those values are accepted
  (`--replace=yes` also accepted).
- `edit` rejects description flags with a hint to `gphotos describe`.
- `--dry-run` for `edit` downloads and reads EXIF, prints the plan (target
  values, replacement disposition), and performs no upload or trash.
- `--dry-run` for `describe` opens the UI, reads the current description, and
  saves nothing.
- `--rewrite-exif` is redundant: `edit` always uses this path. Accept it as a
  deprecated no-op for one release, or remove it.
- `--keep-old` is replaced by `--replace no`.
- `--write-gps` is redundant for location edits: a location edit writes GPS
  (or removes it for `--clear-location`) by default.

## Output contract

JSON:

```json
"modified": {
  "googlePhotosItem": true,
  "exif": true,
  "itemReplaced": true,
  "oldKey": "AF1Qip...",
  "newKey": "AF1Qip..."
}
```

Human-readable line on **stderr** (stdout stays pure JSON so `gphotos ... | jq`
keeps working):

```text
Modified metadata: Google Photos item & EXIF (replaced; old trashed)
Modified metadata: Google Photos item & EXIF (new copy; old kept)
Modified metadata: Google Photos item (description only)
Would modify metadata: Google Photos item & EXIF (replace: yes)
Would modify metadata: Google Photos item (description only)
No changes: EXIF and Google Photos metadata already match
```

Rules:

- `(replaced; old trashed)` only when the new item passed every check and the
  old item was actually trashed.
- `(new copy; old kept)` when `--replace no`, or when `--replace yes` could not
  complete verification and the old item was kept for safety.
- The line is derived from the actual result, not from the flags.
- In a batch, include counts when outcomes differ.

## Why this shape

- **`edit` has one contract.** Every `edit` is file-backed time/location; there
  is no item-only time/location path left to surprise a downloader.
- **`describe` is honest.** It says item-only in the name and output; nobody
  expects the file to carry the description afterward.
- **No mixed flags.** `edit` never accepts description flags, so `--replace`
  never has to mean different things depending on which fields are present.
- **Description preservation.** `edit` still mirrors the old description onto
  the new item; otherwise a date/location edit would drop it.

## Implementation checklist & resolved decisions

1. **Location written to EXIF from resolved target**:
   - `--location` accepts `lat,lng` directly or geocodes place names via Nominatim (`nominatim.openstreetmap.org`, `--pick N`), with zero browser UI writes.
   - `--auto-location` passes the inferred anchor coordinates (`inferredLat`, `inferredLng`) into `writeExif`.
   - `--clear-location` strips all GPS tags (`-GPS:All=`) from EXIF.
   - Date-only edits preserve existing camera GPS or manual `preMeta.locationLat/locationLng` in EXIF so location is never lost on re-upload.
2. **Prohibit UI date/time and location writes**:
   - Removed UI date fallback and UI location restore from `edit`.
   - Mismatches on post-upload `fDcn4b` verification fail with `UPLOAD_DATE_MISMATCH` or `UPLOAD_LOCATION_MISMATCH` and keep the old item (never trashed).
3. **Separate `gphotos describe`**:
   - Extracted UI-backed description set/append/clear into `gphotos describe <key...> ...`.
   - `gphotos edit` preserves existing `preMeta.description` onto the uploaded item and rejects `--description`/`--clear-description` with a hint to use `gphotos describe`.
4. **Live Photo → Motion Photo packaging**:
   - Pure Node.js muxer + ExifTool (`src/gphotos_cli/js/lib/motionphoto.mjs`) matching `#1` (`HEIC + mpvd`) / `#4` (`JPEG + SEFH/SEFT`) with pre-upload layout validation.

## Alternatives considered

- **Keep description in `edit` as a UI-only sub-operation.** Rejected: it
  makes `edit` a mixed contract and forces `--replace` to be conditional.
- **Write description to EXIF and rely on Google Photos to read it.** Rejected
  (disproven by live upload on 2026-12-10: embedded `EXIF:ImageDescription`,
  `XMP:Description`, and `IPTC:Caption-Abstract` appear under Info → "Other"
  only, leaving the item description empty).
- **`--by ui` / `--by exiftool`.** Rejected: the command (`edit` vs `describe`)
  already determines the path; a mode flag would allow prohibited combinations.
- **Optional `--replace`.** Rejected: a keep-old default makes duplicates the
  default; a replace default hides the destructive step. Required `yes|no` is
  the only shape that makes both outcomes explicit.

## Migration

- `gphotos edit --description ...` → `gphotos describe ...`.
- `gphotos edit --date/--time/--tz/--shift` and `--location` now always rewrite
  the file and re-upload. They become slower and change the media key.
- `--rewrite-exif` is redundant; accept as a deprecated no-op for one release
  or remove.
- `--keep-old` maps to `--replace no`.
- Update `README.md`, `skills/google-photo/references/edit.md`,
  `skills/google-photo/SKILL.md`, and `tests/test_python_cli.py`.
- The version is `0.1.0`; a breaking change is acceptable, but document it.

## Resolved questions

- **Place-name resolution**: resolved via direct `lat,lng` parsing or Nominatim geocoding (`nominatim.openstreetmap.org`), avoiding any browser UI location dialog interaction.
- **Google Photos EXIF mismatch handling**: fail the item (`UPLOAD_DATE_MISMATCH` / `UPLOAD_LOCATION_MISMATCH`) and keep the old item; never repair through the UI.
- **Live Photos**: supported via Motion Photo packaging (`#1` HEIC `mpvd` / `#4` JPEG `SEFH/SEFT`); standalone videos remain unsupported for `edit` and supported for `describe` where the description UI exists.
- **Description via EXIF**: live upload on 2026-12-10 confirmed Google Photos does not populate item `Description` from `EXIF:ImageDescription` / `XMP:Description` / `IPTC:Caption-Abstract`; it shows the string only under `"Other"`.
