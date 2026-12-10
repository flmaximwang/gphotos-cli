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

## Bulk-trashing old photos via album view

`gphotos delete <key...>` selects keys in the **main feed**, which requires
scrolling back to the target's date — impractical for years-old photos (a 2019
album in a 10k+ library never loads).

Workaround — do the trashing on the album page instead:

1. `page.goto("https://photos.google.com/album/<albumKey>")`
2. Import `selectAllByKeys` from `js/lib/selection.mjs` and pass the drop keys.
   It selects them page by page inside the album (no date scrolling needed).
3. `page.snapshot()` → find the `More options` button that comes **after**
   `Create or add to album` in the selection toolbar → click by its `ref`.
4. In that menu click the `Move to trash` menuitem (the menu also holds
   "Download", "Edit date & time", "Remove from album").
5. Confirm with the dialog's own `Move to trash` button
   (`[role=dialog] button` with exact text `Move to trash`). Success shows
   `"N moved to trash"` + Undo.

Gotchas:

- `Shift+3` on the **album page** opens "Remove items? / Remove" = remove from
  album only, NOT trash. The toolbar itself has no trash button there — it is
  inside the selection's `More options` menu.
- Two `More options` buttons share the same coordinates (header create menu vs
  selection toolbar), so geometric selection picks the wrong one. Use the
  snapshot ref.
- Album selection count text lags ("278 selected" while 285 are selected);
  trust the `selectAllByKeys` return length.
- Verify afterwards with `listAlbumItems(page, albumKey)` from `js/lib/rpc.mjs`:
  check the new count and that no dropped key is still present.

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
