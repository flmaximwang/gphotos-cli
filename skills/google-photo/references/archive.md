# archive — hide photos from the timeline

Archiving removes a photo from the main timeline without deleting it. The photo
stays in every album it belongs to and remains searchable.

```bash
gphotos archive [--allow-no-album] <key...>
gphotos archive --album NAME [--dry-run] [--limit N]
```

## Managed-album guard

By default `archive` only touches photos already in a **managed album**. The
managed set is `themeAlbums` + `ratingAlbums` from `config.json`, i.e. the same
albums `classify` and `put` write to.

Photos outside that set are reported instead of archived:

```json
{
  "archived": {"gone": ["<mediaKey>"], "stillPresent": []},
  "skippedNotInAlbum": ["<mediaKey>"],
  "notInManagedAlbum": ["<mediaKey>"],
  "allowNoAlbum": false
}
```

Pass `--allow-no-album` only when the user explicitly wants standalone photos
archived. Never add it automatically: a photo with no album would otherwise
vanish from the timeline with no way to find it again.

```bash
gphotos archive --allow-no-album <key...>
```

## Whole-album archive

```bash
# Inspect first
gphotos archive --album "📌 实验室" --dry-run

# Execute
gphotos archive --album "📌 实验室" --limit 2000
```

`--album` looks the title up on the albums page and requires an exact match
(emoji and spacing included). It scrolls the album grid to collect media keys up
to `--limit` (default 2000), then archives the selection and verifies it is gone
from the main timeline.

`--dry-run` stops after metadata lookup and returns:

```json
{"dryRun": true, "album": "📌 实验室", "collected": 312, "items": [{"key": "…", "name": "…", "ts": 0}]}
```

Album mode ignores positional keys; keys are collected from the album itself.

## Output

| Field | Meaning |
| --- | --- |
| `archived.gone` | Confirmed absent from the main timeline. |
| `archived.stillPresent` | Still visible; retry these keys. |
| `skippedNotInAlbum` | Excluded by the guard (no `--allow-no-album`). |
| `notInManagedAlbum` | Not in any managed album (audit field, reported even with the flag). |
| `allowNoAlbum` | Whether the guard was bypassed. |

## Retrying

Google Photos sometimes lazily renders the last tiles, so a few keys can remain.
Re-run with just those:

```bash
gphotos archive --allow-no-album <stillPresent keys...>
```

## Notes

- Archiving is idempotent: already-archived photos are reported as gone.
- Archived photos are still found by `scan` (archived section) and can be added
  to albums; Google Photos' archive view hides the album button, but the CLI
  uses RPC so it works there too.
- Deleting is different: use `delete` only on explicit request. See
  [delete.md](delete.md).
- Unarchiving is done in the Google Photos UI; there is no CLI command for it.
