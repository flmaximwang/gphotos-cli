# gphotos-cli

`gphotos` is a command-line toolkit for organizing a Google Photos library. It
drives a real, already-signed-in browser session through
[ego-browser](https://github.com/flmaximwang/ego-browser), classifies and rates
photos locally, and writes the result back to Google Photos: albums, archive
state, dates, locations, descriptions, uploads, and downloads.

The workflow it is built around is **3D organization**:

| Dimension | Question | Tool |
| --- | --- | --- |
| **Time / trip** | When and where was this taken? | `trip`, `scan`, `monitor` |
| **Theme** | What is in the photo? | `classify --classes …` |
| **Aesthetic** | Is it worth keeping on the timeline? | `rate`, `classify --rate …` |

## Features

- **Browser-backed automation** — reads and mutates Google Photos through the
  same web UI/RPC endpoints a person uses. No Google API key or OAuth app is
  required; you sign in once in the ego-browser profile.
- **Composable classification** — ask one or more independent questions about a
  photo (`theme`, `document_type`, `mood`, or your own labels) in a single run,
  then route each answer to an album, a native Google Photos document type, or a
  manual-confirm bucket.
- **Local aesthetic rating** — LAION Aesthetic Predictor V2 runs in Python with
  PyTorch, using Apple Silicon MPS when available and CPU otherwise.
- **Automatic location backfill** — fill in missing GPS coordinates from the
  nearest geotagged photo within a configurable time window.
- **Safe mutations** — managed-album guards, duplicate-album detection,
  archive verification, and dry-run modes for destructive or bulk operations.
- **EXIF-aware downloads** — download originals (including Live Photos) and audit
  whether their EXIF metadata survived.
- **Portable state** — one state directory, with legacy config filenames still
  supported.

## Requirements

- **Python 3.10 – 3.13** (installed automatically by `uv tool`).
- **Node.js 20 or newer** — the browser-backed commands run their automation
  modules on Node.
- **[ego-browser](https://github.com/flmaximwang/ego-browser)** — the Chromium
  browser that hosts the Google Photos session. Sign in to
  <https://photos.google.com> in that browser profile before running commands.
- **macOS** is the primary supported platform. The native `rate` and `classify`
  model paths also run on Linux; Apple Silicon gets MPS acceleration, everything
  else falls back to CPU.
- Optional: **ExifTool** for `edit --rewrite-exif` and `download` EXIF audits.

## Installation

```bash
uv tool install git+https://github.com/flmaximwang/gphotos-cli.git
gphotos --version
```

Upgrade an existing installation:

```bash
uv tool upgrade gphotos-cli
```

Install from a checkout for development:

```bash
git clone https://github.com/flmaximwang/gphotos-cli.git
cd gphotos-cli
uv sync --extra dev
uv run gphotos --help
```

Both `gphotos` and `gphotos-cli` are installed as entry points.

## Configuration

All mutable state lives in one directory:

| Setting | Default | Meaning |
| --- | --- | --- |
| `--state-dir` / `GPHOTOS_STATE_DIR` | `~/.config/gphotos` | Config, ignore list, trip state, sessions, logs, thumbnails |
| `--space` / `GPHOTOS_SPACE_ID` | *(unset — ephemeral)* | Reuse an open `ego-browser` TaskSpace across commands |
| `GPHOTOS_MODEL_DIR` | `~/.cache/gphotos/models` | Cached model weights (CLIP backbone + LAION head) |
| `GPHOTOS_ENV_FILE` | `<state-dir>/.env` | Optional dotenv file for provider credentials |
| `GPHOTOS_THUMB_DIR` | `<state-dir>/thumbs` | Thumbnail cache used by `rate --keys` |

Files inside the state directory:

| File | Purpose |
| --- | --- |
| `config.json` | Main configuration (legacy alias: `gphotos_lab.config.json`) |
| `ignored.json` | 60-day ignore list written by `gphotos ignore` (legacy: `gphotos_lab_ignored.json`) |
| `trip_state.json` | Current trip/stay written by `gphotos trip set` (legacy: `gphotos_trip_state.json`) |
| `sessions.json` | Active reusable `ego-browser` TaskSpace metadata (TTL + ownership tracking) |
| `gphotos.log` | Rolling execution log (legacy: `gphotos_lab.log`) |
| `thumbs/` | Screenshots exported by `gphotos thumbs` |

## Reusable Browser Sessions (`launch` / `close`)

By default (no `--space` and no `GPHOTOS_SPACE_ID`), every browser command runs
in **ephemeral mode**: it opens a temporary `ego-browser` TaskSpace, runs the
operation, and closes it automatically via `task.finish({ keep: [] })`.

For multi-step workflows (`scan` -> `thumbs` -> `metadata` -> `edit` -> `put` ->
`archive`), use **explicit session mode** to reuse a single warm TaskSpace and
`p1` tab without cold-starting Google Photos on every command:

```bash
SPACE_ID=$(gphotos launch --id-only)
trap 'gphotos close --space "$SPACE_ID"' EXIT

export GPHOTOS_SPACE_ID="$SPACE_ID"
gphotos scan --days 3
gphotos metadata <key1> <key2>
gphotos put --album "📌 风景" <key1>
```

Session management commands:

- `gphotos launch [--name NAME] [--ttl SECONDS] [--id-only]` — create a
  TaskSpace, pre-warm `https://photos.google.com/` on `p1`, record metadata in
  `sessions.json`, and print JSON (including `space_id` and `export_hint`).
- `gphotos --space <id> <cmd> ...` or `gphotos <cmd> --space <id> ...` or
  `GPHOTOS_SPACE_ID=<id>` — attach to the existing TaskSpace, reuse the warm
  `photos.google.com` page and `WIZ_global_data` tokens without redundant
  navigation, and keep the TaskSpace open on exit.
- `gphotos status [--offline]` — list tracked sessions reconciled against
  `listTaskSpaces()`, pruning dead entries automatically.
- `gphotos close [<id>] [--space <id> | --all | --expired]` — close the target
  TaskSpace(s) via `task.finish({ keep: [] })` and remove their metadata.

Concurrency & resilience:
- **Per-space locking**: commands targeting different TaskSpaces acquire
  independent locks (`.gphotos.space-<id>.lock`), so concurrent agents or cron
  jobs do not collide on the same `p1` tab.
- **Token refresh & dirty-page recovery**: stale `WIZ_global_data` / HTTP 401
  responses trigger a single reload of `photos.google.com` and retry; lingering
  modals are dismissed with `Escape`; `EGO_PAGE_UNRESPONSIVE` is recovered
  cleanly without poisoning subsequent commands.
- **Interactive login handoff**: if Google redirects to `accounts.google.com`
  mid-session, `gphotos` hands off control (`task.handOff()`) instead of closing
  the space; once you finish signing in, subsequent `--space <id>` commands
  automatically resume via `takeOverTaskSpace(<id>)`.

Start from [`examples/config.example.json`](examples/config.example.json) and
copy it to `<state-dir>/config.json`. Everything is optional; the defaults are
generic and contain no location data. In particular:

- `anchor` defaults to `null` and `residentAreas` defaults to `[]`, which
  disables distance-based auto-classification until you describe your own areas.
- `residentAreas` accepts `polygon`, `bbox`, `circle`, or a plain name matched
  against place names.
- `classGroups` and `ratingGroups` let you define reusable label sets and rating
  buckets for `classify`. A `classGroups.<name>.labels` may be a list or a
  `{label: description}` mapping; a `ratingGroups` entry may omit `albums` and
  inherit the global `ratingAlbums` mapping by position.

### Provider credentials

The default `jev` classifier and rater read their endpoint and credentials from
the process environment, falling back to the dotenv file resolved above:

```dotenv
JEV_BASE_URL=https://your-endpoint.example/v1
JEV_API_KEY=...
JEV_MODEL=jev-latest
```

`--classifier` and `--rater` select a backend explicitly, and
`gphotos classify --list-models` reports which backends are configured.

## Quick start

```bash
# 1. See what the last few days look like
gphotos monitor --days 3

# 2. Scan the main timeline (read-only)
gphotos scan --days 7 --limit 200

# 3. Export thumbnails for the scan results
gphotos thumbs --limit 20 <mediaKey> <mediaKey> ...

# 4. Run the standard 3D pass: theme + document type + star rating
gphotos classify \
  --classes theme \
  --classes document_type \
  --rate stars \
  --classifier jev \
  --rater laion \
  <mediaKey> ...

# 5. Move a hand-picked batch into an album, leaving it on the timeline
gphotos put --album "Trip 2026" --no-archive <mediaKey> ...

# 6. Archive standalone photos (explicit opt-in guard)
gphotos archive --allow-no-album <mediaKey> ...
```

## Command reference

Global options apply to every subcommand:

```text
--state-dir PATH     State directory (default: ~/.config/gphotos)
--env-file PATH      Dotenv file for provider credentials
-V, --version        Print the version
-h, --help           Show help
```

### Library overview

| Command | Description |
| --- | --- |
| `gphotos monitor [--days N] [--limit N]` | Deterministic cron-style check. Prints `STATUS: IDLE`, `ACTION_NEEDED`, or `ERROR` plus the items needing action. Always exits 0. |
| `gphotos scan [--days N] [--limit N]` | Read-only scan of the main timeline with trip/theme/rating context. |
| `gphotos metadata <key...>` | Fetch per-photo metadata (`fDcn4b`): time, timezone offset, GPS, albums, rating, residency match. Aliases: `meta`, `info`. |
| `gphotos thumbs [--limit N] <key...>` | Render thumbnails into the thumbnail directory for rating/classification. |
| `gphotos unclassified [options]` | Sweep the library for photos that are in no album and collect them into the triage album (`❓未归档` by default). |
| `gphotos ignore <key> [reason]` | Hide unclassified photos from triage for 60 days (`ignored.json`). |

`metadata` fetches download information (dimensions, upload time) automatically
for small batches (15 keys or fewer). Override with `--with-download-info` or
`--no-download-info`.

### Trip / time

| Command | Description |
| --- | --- |
| `gphotos trip show` | Show the persisted current stay/trip. |
| `gphotos trip set --place NAME --start YYYY.MM.DD [--album TITLE]` | Start a trip at a place and date. The album title defaults to `<place>-<date>`. |
| `gphotos trip set --resident [--place NAME] --start YYYY.MM.DD` | Mark the current stay as resident (daily albums get the `日常` prefix). |
| `gphotos trip clear` | Forget the current stay/trip. |

`scan` and `classify` use this state to decide whether a photo belongs to a trip
album or to the resident daily timeline.

### Classification and rating

| Command | Description |
| --- | --- |
| `gphotos rate [dir_or_files...] [--keys KEY...] [options]` | Score local images (or cached thumbnails) with LAION Aesthetic Predictor V2 and map scores to 1–5 stars. |
| `gphotos classify [options] <target...>` | Run one or more classification groups, optionally rate, and emit an action plan. |

`classify` is composable — there is no `--mode 3d`:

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
  <target> ...
```

| Option | Meaning |
| --- | --- |
| `--classes GROUP` | Add one classification question. Repeat for multiple groups. Accepts a built-in preset (`theme`, `document_type`, `legacy`), a config-defined `classGroups` entry, or an inline list (`mood=happy,calm` or `cat,dog,other`). |
| `--rate SPEC` | Produce a rating. `stars` is the standard 1–5 star scale; `none` disables rating. |
| `--classifier NAME` | Visual classifier backend (default: `jev`). |
| `--rater laion\|jev\|none` | Rating backend. `laion` is the local LAION V2 model, `jev` asks the vision backend for an expected score, `none` disables rating. `jev:<model>` pins that model for the combined classifier call. |
| `--threshold FLOAT` | Confidence below which a group answer is sent to manual confirmation (default `0.55`). |
| `--thresholds T2,T3,T4,T5` | Four ascending star cutoffs when the LAION rater is used (default `4.5,5.2,5.8,6.4`). |
| `--keep-min-rating N` | Minimum star rating for `portrait`/`landscape` to stay on the main timeline (default `3`; any integer `>= 1`, no upper cap). |
| `--list-models` | Show available classifier/rater backends and whether they are configured. |
| `--list-presets` | Show built-in and config-defined class presets, their labels, and album mappings. |

#### Retention policy

The default `theme` + `document_type` pass implements this policy:

- `cover` (`📌封面`) is never archived and is not rated.
- `document` (`资料`) is not rated; it is added with the native
  `put --document <TYPE>` action and archived.
- `portrait` and `landscape` at `>= 3★` (configurable with
  `--keep-min-rating`) stay unarchived on the main timeline.
- Every other theme, plus `portrait`/`landscape` below the minimum, is archived
  after being placed in its album.

If a rating that the decision needs fails, the item is planned as `confirm`
with `confirmReason: "rating_error"`, `rating: null`, and `shouldArchive:
false`; a failed rating is never silently archived.

#### Native document types

`gphotos put --document TYPE` uses Google Photos' own document categories:

```text
Books & magazines   Event information   Identity        Notes
Payment methods     Receipts            Recipes & menus Social
```

`gphotos put --screenshot` adds photos to **Screenshots & recordings** instead.

### Editing

| Command | Description |
| --- | --- |
| `gphotos edit date <key...> [options]` | File-backed date/time/timezone edit (EXIF rewrite + re-upload + verify). |
| `gphotos edit location <key...> [query] [--pick N]` | File-backed location edit (place name via Nominatim or `lat,lng` -> EXIF GPS + re-upload + verify). |
| `gphotos edit location --clear <key...>` | Remove GPS tags from the file and re-upload. |
| `gphotos edit <key...> [combined options] [--replace yes\|no]` | Apply date/location edits in one pass (`--replace yes` trashes old copy after verification; `--replace no` / `--keep-old` keeps it). |
| `gphotos edit location --auto <key...>` | Backfill missing GPS from the nearest geotagged photo into EXIF. |
| `gphotos edit --auto-location <key...>` | Same as above, as a shortcut. |
| `gphotos describe <key...> "text" [--append]` | Set, append, or clear (`--clear`) Google Photos item description (UI-backed). |

Automatic location backfill options:

```text
--window-hours N   Search ±N hours around each photo (default 8)
--max-hours N      Alias for the same search window
--force-location   Overwrite photos that already have GPS
--dry-run          Plan only; report would_backfill instead of writing
```

Each item is reported as `backfilled`, `would_backfill`, `skipped_has_gps`, or
`no_anchor_within_window`.

### Albums, archive, and deletion

| Command | Description |
| --- | --- |
| `gphotos put --album NAME [--album NAME ...] [--no-archive] [--dry-run] <key...>` | Add photos to one or more albums (creating them when missing), verify membership, then archive unless `--no-archive` is given. At least one `--album` is required in this mode. |
| `gphotos apply ...` | Legacy alias of `put`. |
| `gphotos put --document TYPE [--no-archive] [--dry-run] <key...>` | Add photos to a native Google Photos document category. |
| `gphotos take --album NAME [--album NAME ...] [--album-key KEY] [--unarchive] [--dry-run] <key...>` | Reverse `put`: remove photos from one or more albums (via `ycV3Nd` RPC; photos stay in the library), verify removal, and optionally `--unarchive`. |
| `gphotos take --document [TYPE] [--unarchive] [--dry-run] <key...>` | Remove photos from native Google Photos Documents (optional `--unarchive`). |
| `gphotos take --screenshot [--unarchive] [--dry-run] <key...>` | Remove photos from **Screenshots & recordings** (optional `--unarchive`). |
| `gphotos archive [--allow-no-album] <key...>` | Archive photos from the main timeline. By default only photos in a managed album are eligible. |
| `gphotos archive --album NAME [--dry-run] [--limit N]` | Archive every photo inside an album. |
| `gphotos delete <key...>` / `gphotos trash <key...>` | Move photos to Google Photos Trash. |
| `gphotos delete --album NAME [--album-key KEY] [--dry-run] [--all-duplicates] [--force]` | Delete album containers only; photos stay in the library. |

### Upload and download

| Command | Description |
| --- | --- |
| `gphotos upload [--album NAME] [--archive] [--dry-run] <file...>` | Upload local images/videos, optionally album them and archive them. |
| `gphotos download --album NAME [options]` | Download an album's originals and audit EXIF integrity. |
| `gphotos download <key...> [options]` | Download specific photos by media key. |

### Ignore list

```bash
gphotos ignore <key> [reason]
```

Records a photo as intentionally skipped for 60 days so `monitor`/`scan` stop
surfacing it. The optional reason defaults to `not_lab`.

## How classification works

`classify` separates *questions* from *actions*:

1. Each `--classes` argument builds a `ClassGroup`: a mutually exclusive label
   set with an optional album mapping.
2. The classifier answers every group for every target, with a confidence.
3. Answers below `--threshold` go to a confirmation bucket instead of being
   auto-applied.
4. Answers at or above the threshold are planned into actions: album placement,
   native document type, archive/no-archive, or rating album.
5. Optional `--rate stars` adds a 1–5 star rating, either from the local LAION
   model or from the vision backend's expected score.

Because the groups are independent, you can combine the shipped presets with
your own:

```bash
# Built-in 3D preset
gphotos classify --classes theme --classes document_type --rate stars <targets>

# Mixed built-in + inline group
gphotos classify --classes theme --classes mood=happy,calm,sad <targets>

# Custom labels only, no rating
gphotos classify --classes cat,dog,other --rate none <targets>
```

Run `gphotos classify --list-presets` for the exact labels and album mappings
in your installation.

## State, safety, and concurrency

- Browser operations are serialized with a per-state-directory file lock, so
  concurrent cron/manual runs queue instead of racing on the same Google Photos
  session.
- `archive` refuses photos that are not in a managed album unless
  `--allow-no-album` is passed explicitly.
- `delete --album` refuses ambiguous duplicate titles; target one with
  `--album-key` or opt into all duplicates with `--all-duplicates`. Managed
  albums additionally require `--force`.
- Photo deletion always means *move to Trash*, which is recoverable for the
  account's retention window.
- Archive/deletion verify the result after the mutation and report
  `stillPresent` keys for retry.

## Development

```bash
uv sync --extra dev
pytest
node --test tests/test_js_modules.mjs
```

The Python package owns the CLI, config, locking, rating, and classification.
The browser automation lives in `src/gphotos_cli/js/` as ESM modules and is
driven through ego-browser's Node task space.

```text
src/gphotos_cli/          Python package (CLI, models, config, bridge)
src/gphotos_cli/js/       Node.js browser automation (.mjs)
skills/google-photo/      Agent-facing skill and operation references
examples/                 Example configuration
tests/                    Python + Node tests
```

## License

MIT. See [LICENSE](LICENSE).
