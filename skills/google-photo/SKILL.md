---
name: google-photo
description: "Organize Google Photos: classify, rate, edit, archive."
version: 3.2.0
author: Hermes Agent
license: MIT
platforms: [macos]
metadata:
  hermes:
    tags: [google-photos, ego-browser, classify, rate, laion, archive, edit, auto-location, upload, download, exif]
    related_skills: [ego-browser]
---

# Google Photos (`google-photo`)

`gphotos` organizes a Google Photos library from the command line. Browser-backed
commands drive an already-signed-in ego-browser session; classification and
aesthetic rating run locally in Python (LAION Aesthetic Predictor V2 on Apple
Silicon MPS or CPU).

The organizing model is **3D**: time/trip, visual theme, and aesthetic rating
are independent questions whose answers are composed into album, document, and
archive decisions.

## When to Use

- Running the daily or on-demand photo sweep: `monitor`, `scan`, `metadata`,
  `thumbs`.
- Classifying photos into theme or document groups and deciding what stays on
  the timeline: `classify`.
- Scoring photos aesthetically into 1–5 stars: `rate` or `classify --rate stars`.
- Editing date, location, or description, including backfilling missing GPS from
  nearby geotagged photos: `edit`, `edit location --auto`.
- Adding photos to albums, native Google Photos document categories, or the
  Screenshots collection: `put`, `put --document`, `put --screenshot`.
- Archiving, trashing, uploading, downloading, or sweeping unclassified photos:
  `archive`, `delete`, `upload`, `download`, `unclassified`.
- Recording a photo as intentionally skipped: `ignore`.

## Install and configure

```bash
uv tool install git+https://github.com/flmaximwang/gphotos-cli.git
```

Requirements:

- Node.js 20+ for the browser automation modules.
- [ego-browser](https://github.com/flmaximwang/ego-browser) with a signed-in
  Google Photos session. Sign in once in that profile; `gphotos` reuses it.
- macOS on Apple Silicon gets MPS acceleration. Other platforms use CPU for
  `rate`/`classify` model work.

State and configuration:

| Setting | Default | Purpose |
| --- | --- | --- |
| `--state-dir` / `GPHOTOS_STATE_DIR` | `~/.config/gphotos` | `config.json`, ignore list, trip state, `sessions.json`, logs, thumbnails |
| `--space` / `GPHOTOS_SPACE_ID` | *(unset — ephemeral)* | Reuse an open `ego-browser` TaskSpace across multi-step commands |
| `GPHOTOS_MODEL_DIR` | `~/.cache/gphotos/models` | CLIP backbone and LAION head cache |
| `GPHOTOS_ENV_FILE` | `<state-dir>/.env` | Provider endpoint/credentials |

`config.json` is optional; legacy `gphotos_lab.config.json` (and the other
legacy `gphotos_lab_*` filenames) are still read when the new names are absent.

Provider credentials come from the environment or the dotenv file and use
`JEV_BASE_URL`, `JEV_API_KEY`, `JEV_MODEL`. `--classifier` and `--rater` choose
the backend; `gphotos classify --list-models` reports which are configured.

## Daily workflow

For single one-off commands, omit `--space` (ephemeral mode opens and closes a
TaskSpace automatically). For multi-step workflows, launch one warm TaskSpace
and **always** close it in a `trap`/finally block:

```bash
SPACE_ID=$(gphotos launch --id-only)
trap 'gphotos close --space "$SPACE_ID"' EXIT
export GPHOTOS_SPACE_ID="$SPACE_ID"

gphotos scan --days 7 --limit 200   # read-only timeline scan (reuses warm p1)
gphotos thumbs --limit 30 <key> ... # materialize thumbnails for local models
gphotos classify --classes theme --classes document_type \
                 --rate stars --classifier jev --rater laion <key> ...
# ... apply put / edit / archive with the same GPHOTOS_SPACE_ID ...
```

If Google redirects to `accounts.google.com` mid-session, `gphotos` hands off
control (`task.handOff()`) without closing the space; once the user finishes
signing in, subsequent commands with `--space <id>` resume automatically via
`takeOverTaskSpace(<id>)`.

`scan`, `metadata`, and `classify` are read-only. They return JSON and print it
to stdout; mutations happen only through `put`, `archive`, `edit`, and `delete`.

`monitor` prints one of `STATUS: IDLE`, `ACTION_NEEDED`, `ERROR`.

## Command map

| Command | Purpose |
| --- | --- |
| `launch [--name NAME] [--ttl SEC] [--id-only]` | Create and warm a reusable `ego-browser` TaskSpace on `photos.google.com` (`p1`). |
| `close [ID] [--space ID \| --all \| --expired]` | Finish and close TaskSpace session(s) cleanly (`task.finish({ keep: [] })`). |
| `status [--offline]` | List tracked TaskSpace sessions (reconciled with `listTaskSpaces()` unless `--offline`). |
| `monitor [--days N] [--limit N]` | Report what needs attention. Exits 0 with a `STATUS:` line. |
| `scan [--days N] [--limit N]` | Scan the main timeline with trip/theme/rating context. |
| `metadata <key...>` | Per-photo metadata; aliases `meta`, `info`. `--with-download-info` / `--no-download-info` control the extra fetch (default on for ≤15 keys). |
| `trip show\|set\|clear` | Record the current trip or resident stay; `set --place NAME --start YYYY.MM.DD [--album TITLE]` or `set --resident --start ...`. |
| `thumbs [--limit N] <key...>` | Save thumbnails into `<state-dir>/thumbs`. |
| `rate [paths...] [--keys ...]` | Local LAION aesthetic rating → 1–5 stars. |
| `classify [options] <target...>` | Compose class groups and an optional rating; emit an action plan. |
| `put --album NAME ... [--no-archive] [--dry-run] <key...>` | Add to one or more albums (at least one `--album` required), then archive; alias `apply`. |
| `put --document TYPE [--no-archive] [--dry-run] <key...>` | Add to a native document category (not combinable with `--album`). |
| `put --screenshot [--dry-run] <key...>` | Add to Screenshots & recordings. |
| `take --album NAME ... [--album-key KEY] [--unarchive] [--dry-run] <key...>` | Reverse `put`: remove photos from one or more albums (keeps photos in library), verify removal, optional `--unarchive`. |
| `take --document [TYPE] [--unarchive] [--dry-run] <key...>` | Remove photos from native Google Photos Documents (optional `--unarchive`). |
| `take --screenshot [--unarchive] [--dry-run] <key...>` | Remove photos from Screenshots & recordings (optional `--unarchive`). |
| `archive [--allow-no-album] <key...>` | Archive individual photos. |
| `archive --album NAME [--dry-run] [--limit N]` | Archive an entire album. |
| `delete <key...>` / `trash` | Move photos to Trash. |
| `delete --album NAME [--album-key KEY]` | Delete album containers only. |
| `upload [--album NAME] [--archive] [--dry-run] <file...>` | Upload local media. |
| `download --album NAME` / `download <key...>` | Download originals and audit EXIF. |
| `unclassified [options]` | Sweep photos that are in no album. |
| `ignore <key> [reason]` | Suppress a photo for 60 days. |

Global options (`--state-dir`, `--env-file`, `-V/--version`) must come **before**
the subcommand.

## classify: groups in, action plan out

`classify` is composable. Each `--classes` adds one independent question; each
answer maps to a label, and a label may map to an album. `--rate` adds an
aesthetic scale. There is no `--mode 3d`.

```bash
gphotos classify \
  --classes theme \
  --classes document_type \
  --rate stars \
  --classifier jev \
  --rater laion \
  --threshold 0.55 \
  --thresholds 4.5,5.2,5.8,6.4 \
  --keep-min-rating 3 \
  <mediaKey | image path | directory> ...
```

### Class group sources

Pass `--classes` once per group, in priority order (the first group is the
primary `theme`):

- Built-in presets: `theme`, `document_type`, `legacy`, `basic`.
- A `classGroups` entry from `config.json`, selected by its key.
- Inline `name=label1,label2` (`--classes mood=happy,calm`).
- Inline with descriptions: `name=label1:desc|label2:desc`.
- Bare labels: `--classes cat,dog,other` → auto-named `group_N`.

`gphotos classify --list-presets` prints the exact labels, descriptions, album
maps, skip-rating labels, and keep-timeline labels for your installation.
`--list-models` prints classifier and rater backends.

### Target types

- A **media key** resolves to `<state-dir>/thumbs/<key>.png`; run `gphotos thumbs`
  first or the item is reported as an error.
- A **local image file** is used directly; its `stem` becomes the key.
- A **directory** expands to its image files (sorted).

### Rating

`--rate` accepts `stars` (aliases `1-5`, `aesthetic`), `stars:T2,T3,T4,T5` to
override cutoffs, a bare `T2,T3,T4,T5`, a `ratingGroups` key from config, or an
inline `name=1:A,2:B` mapping. A `ratingGroups` entry that omits `albums`
inherits the global `ratingAlbums` by position, and `labels` may be a list or a
`{label: description}` mapping. `--rater` selects the backend: `laion` (local,
default), `jev` (the vision backend's own score), `jev:<model>` (pin that model
for the combined call), or `none`. `--thresholds` only applies with `--rate` and
only affects the LAION mapping.

The LAION score → star mapping is: `< T2` → 1, `< T3` → 2, `< T4` → 3, `< T5` → 4,
otherwise 5. Defaults are `4.5,5.2,5.8,6.4`.

### Decision fields

One JSON document is printed with `results` (one per target) and a `grouped`
plan. Each result carries:

| Field | Meaning |
| --- | --- |
| `action` | `put`, `document`, `rate`, `confirm`, or `error`. |
| `classes` | Per-group `{label, confidence, probabilities, skippedRating}`. |
| `theme` / `themeConfidence` | Primary group answer. |
| `rating`, `ratingAlbum`, `ratingSource` | Optional star result and album (`rating` is `null` when rating failed). |
| `documentType` | Native document category when the item is a document. |
| `albums` / `suggestedAlbums` | Planned albums (empty for `confirm`). |
| `keepOnTimeline` / `shouldArchive` | Retention decision. |
| `confirmReason` | `low_confidence`, `food_home_vs_restaurant`, or `rating_error`. |
| `ratingError` | Present when the rater failed; the item becomes `confirm`. |

`grouped` contains `putByAlbum`, `putByGroup`, `putRatings`, `documents`,
`keepOnTimeline`, `archive`, `confirm`, and `errors` — ready to feed into `put`
and `archive`.

### Retention policy

With the default `theme` + `document_type` groups:

- `cover` (`📌封面`) is always `keepOnTimeline`; apply its album with
  `put --no-archive`.
- `portrait` and `landscape` stay on the timeline at `>= --keep-min-rating`
  stars (default 3; any integer `>= 1`, no upper cap); below that they are
  archived.
- Every other theme with an album is archived after placement.
- A document answer (`document` theme, or any non-`none` `document_type`) skips
  rating, clears albums, and becomes `action: document` with `shouldArchive:
  true`.

Confidence below `--threshold` turns the item into `action: confirm`; ambiguous
home-vs-restaurant food adds `food_home_vs_restaurant`. If the rater itself
fails on a photo that needed a rating, the item is `confirm` with
`confirmReason: rating_error`, `rating: null`, and `shouldArchive: false`.
Confirm items are never auto-archived.

Apply the plan explicitly, for example:

```bash
gphotos put --album "📌肖像" --no-archive <key>
gphotos put --album "📌风景" <key>
gphotos put --document Receipts <key>
gphotos archive --allow-no-album <key>
```

## edit and describe: metadata, MotionPhoto, and descriptions

```bash
# File-backed date/time/timezone edit (EXIF rewrite -> re-upload -> verify -> trash old)
gphotos edit date <key> --date 2025.10.01 --time 14:30 --tz auto

# File-backed location edit (Nominatim or lat,lng -> EXIF GPS -> re-upload -> verify)
gphotos edit location <key> "Tokyo Tower"
gphotos edit location <key> --clear-location

# Keep old item instead of trashing after verification
gphotos edit <key> --date 2025.10.01 --replace no

# Item description (UI-backed; separated from `edit`)
gphotos describe <key> "text" --append
gphotos describe <key> --clear

# Backfill missing GPS from the nearest geotagged photo within ±8h
gphotos edit location --auto <key...>
gphotos edit --auto-location --window-hours 8 --dry-run <key...>
```

Auto-location options: `--window-hours N` (search window, default 8, from config
`backfillMaxHours`), `--max-hours N` (legacy alias), `--force-location`
(overwrite photos that already have GPS), `--dry-run` (plan only). Per item it
reports `backfilled`, `would_backfill`, `skipped_has_gps`, `no_anchor_within_window`,
`no_timestamp`, or `error`. Photos that already have GPS are skipped by default.

`gphotos edit` always runs the file-backed pipeline (download → ExifTool →
MotionPhoto mux for Live Photos → re-upload → restore metadata/albums → verify via
`fDcn4b` → trash old when `--replace yes`, the default). It never touches the web
UI date/time or location editors; descriptions are edited separately via
`gphotos describe`.

## Safety rules

- Photo deletion always means **move to Trash**; it is recoverable for the
  account's retention window.
- `archive` refuses photos not in a managed album unless `--allow-no-album` is
  passed explicitly.
- `delete --album` only removes album containers; photos stay in the library.
  Duplicate titles are refused unless you target `--album-key` or pass
  `--all-duplicates`. Managed albums need `--force`.
- Album mode and explicit keys cannot be mixed in `delete` or `download`.
- Browser operations take a per-state-directory lock; concurrent runs queue.
- Archive and delete verify the mutation and report `stillPresent` keys.

## References

- `references/classify.md` — groups, presets, config, decision fields, retention.
- `references/rate.md` — LAION V2, thresholds, devices, weights cache.
- `references/edit.md` — file-backed date/location/MotionPhoto edit, auto-location, `describe`.
- `references/archive.md` — individual and whole-album archive.
- `references/delete.md` — photo trash vs album container deletion.
- `references/upload.md` — uploads, albums, archiving, dedup.
- `references/download.md` — originals, album downloads, EXIF audit.
- `references/unclassified.md` — library sweep and triage album.
- `references/restore-albums.md` — mirror Apple Photos album membership back into Google Photos (RPC only, incremental).

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `image not found` for a key | Thumbnail missing. Run `gphotos thumbs <key>` or pass a local path. |
| Browser command hangs or reports `ACTION_NEEDED` | ego-browser is not signed in or a confirmation dialog is open; sign in and retry. |
| `classify` exits 2 | Bad group/rating spec or classifier not configured; `--list-models` and `--list-presets` show what is available. |
| MPS out of memory in `rate` | Lower `--batch-size` (default 16) or use `--device cpu`. |
| First `rate` run is slow | One-time CLIP backbone download into `GPHOTOS_MODEL_DIR`. |
| Empty `scan` result | Wrong `--days`/`--limit`, or the session is signed into another account. |
