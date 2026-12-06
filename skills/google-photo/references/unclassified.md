# unclassified — sweep photos that are in no album

Find every photo that belongs to **no** album and collect it into a triage album
(`❓未归档` by default). This is a library-wide RPC sweep, not grid scrolling, so
it works the same for main-timeline and archived photos.

```bash
gphotos unclassified [options]

  --dry-run            plan only, no album writes
  --album NAME         target album (default ❓未归档 / config unclassifiedAlbum)
  --limit N            stop after N photos
  --days N             only photos from the last N days
  --since YYYY-MM-DD   start of the date window
  --until YYYY-MM-DD   end of the date window
  --main-only          skip archived photos
  --archived-only      only archived photos
  --batch-size N       photos per add call (default 50)
  --skip-meta          skip the per-item metadata double-check (faster, less safe)
  --archive            archive collected photos after adding (off by default)
```

`--main-only` and `--archived-only` are mutually exclusive.

## Examples

```bash
# Full-library preview
gphotos unclassified --dry-run

# Collect everything into the triage album (does not archive)
gphotos unclassified

# Recent or windowed
gphotos unclassified --days 30 --dry-run
gphotos unclassified --since 2025-01-01 --until 2025-12-31 --dry-run

# Capped batch, custom album
gphotos unclassified --limit 50 --album "待整理"
```

## How it works

1. List every album and collect each album's member `dedupKey`s. If any album
   cannot be read, the run aborts rather than guessing.
2. Paginate the whole library (main timeline and/or archive).
3. Compute the set difference, excluding members of the target album itself so
   repeated runs are idempotent.
4. Unless `--skip-meta`, fetch metadata for candidates to catch shared-album
   membership that the album list does not expose.
5. Create the target album if needed, then append in batches.
6. Re-read the album and report `verifiedCount` / `missingKeys`.

## Guardrails

- **Not archived by default.** `❓未归档` is a staging album, so collected photos
  stay on the main timeline (already-archived photos stay archived). Pass
  `--archive` only when explicitly requested.
- **Dry-run first on a fresh sweep**; review `foundMain`, `foundArchived`, and
  `byYear` before adding hundreds of items.
- `targetAlbumAlsoInOtherAlbums` shows how many photos already in the triage
  album have since been placed elsewhere — a signal that they are triaged.

## Output

```json
{
  "dryRun": true,
  "targetAlbum": "❓未归档",
  "targetAlbumKey": "<mediaKey>",
  "createdAlbum": false,
  "targetAlbumAlsoInOtherAlbums": 3,
  "found": 184,
  "foundMain": 120,
  "foundArchived": 64,
  "byYear": {"2023": 20, "2024": 90, "2025": 74},
  "items": [{"key": "<mediaKey>", "name": "IMG_0001.jpg", "ts": 0, "archived": false}],
  "addedCount": 0,
  "verifiedCount": 0,
  "missingKeys": []
}
```

With `--dry-run`, `addedCount` and `verifiedCount` stay 0 and `missingKeys` is
empty. A non-dry run reports how many were attempted, added, and verified.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Count looks too high | Previously triaged photos may have been removed from the album; check `targetAlbumAlsoInOtherAlbums`. |
| `missingKeys` non-empty | Re-run; the album read can lag behind the add call. |
| Sweep is slow | `--skip-meta` speeds it up at the cost of the shared-album double-check. |
| Nothing found | Everything is already in some album, or the date window is too narrow. |
