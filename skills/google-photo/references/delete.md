# delete — trash photos or remove album containers

Two different deletions:

- **Photos** → moved to Google Photos Trash. Recoverable for the account's
  retention window (30 days, or up to 60 for backed-up items).
- **Albums** → the container is removed. The photos inside remain in the library
  (`photosDeleted: false`).

```bash
gphotos delete <key...>            # alias: gphotos trash
gphotos delete --album NAME [--album-key KEY] [--dry-run] [--all-duplicates] [--force]
```

## When to delete

Only on an explicit user request, naming the targets. Do not delete during a
routine sweep, and do not delete items merely because a classifier rejected them
— use `archive` or `ignore` instead.

Before deleting, confirm the exact media keys (and filename/timestamp from
`metadata` or `scan`). For albums, `--dry-run` first when the title might be
ambiguous.

## Deleting photos

```bash
gphotos delete <mediaKey> <mediaKey>
```

The command loads the main feed, selects the requested keys, uses the toolbar
"Move to trash" action (or `Shift+3`), confirms every dialog (skipping Cancel),
then verifies the photos are gone from the main feed.

Output:

```json
{
  "requested": 2,
  "selected": 2,
  "clickedBtn": "Move to trash",
  "dialogs": ["Move 2 items to trash?"],
  "trashed": {"gone": ["<mediaKey>"], "stillPresent": []}
}
```

`selected: 0` usually means the photo is archived (not in the main feed) or
already trashed. Archived photos cannot be trashed from the main feed; unarchive
them first.

### Rules

- Album flags and positional keys cannot be mixed.
- Verify `trashed.gone` before reporting success; retry `stillPresent`.

## Deleting albums

```bash
# Preview resolution and counts
gphotos delete --album "临时相册" --dry-run

# Unique title
gphotos delete --album "临时相册"

# One specific album among duplicates
gphotos delete --album-key <mediaKey>

# Several albums at once
gphotos delete --album "临时A" --album "临时B"

# Every album sharing a duplicated title
gphotos delete --album "重复相册名" --all-duplicates

# A managed album requires --force
gphotos delete --album "📌 实验室" --force
```

Behaviour:

- Titles are matched exactly (emoji and spacing matter).
- Duplicate titles are **refused** rather than guessed: the output lists each
  match's `albumKey` and item count. Re-run with `--album-key` or
  `--all-duplicates`.
- Managed albums (`managedAlbums` = configured theme + rating albums) are
  blocked unless `--force` is passed.
- `--album-key` can be combined with `--album` values.
- Deletion is verified by re-listing albums; `photosDeleted` is always `false`.

Output:

```json
{
  "dryRun": false,
  "matched": [{"key": "<mediaKey>", "title": "临时相册", "count": 12, "matchedBy": "title", "isManagedAlbum": false}],
  "notFound": [],
  "ambiguous": [],
  "blockedManaged": [],
  "deleted": [{"key": "<mediaKey>", "title": "临时相册", "ok": true}],
  "failed": [],
  "verifiedGone": ["<mediaKey>"],
  "stillPresent": [],
  "photosDeleted": false
}
```

## Undo

Photo deletion is reversible from Google Photos Trash within the retention
window. Album-container deletion cannot be undone; the photos survive, but the
album and its ordering/sharing are gone.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `selected: 0` | Photo archived, already trashed, or a different account is signed in. |
| `ambiguous` with several matches | Pick one `--album-key`, or use `--all-duplicates` deliberately. |
| `blockedManaged` | Add `--force`, and only after confirming the album is genuinely disposable. |
| Album not found | Check exact title punctuation and emoji spacing. |
