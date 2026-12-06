# upload — local files to Google Photos

Upload images and videos through the signed-in browser session, optionally into
an album and optionally archived.

```bash
gphotos upload [--album NAME] [--archive] [--dry-run] <file...>
```

| Option | Meaning |
| --- | --- |
| `--album NAME` | Add the new items to this album, creating it if missing. |
| `--archive` | Archive the new items from the main timeline after upload. |
| `--dry-run` | Validate local paths and sizes; open no browser and upload nothing. |

Paths must be existing, readable regular files. Directories are not expanded.
Quote paths that contain spaces.

## Examples

```bash
gphotos upload /photos/IMG_0001.jpg /photos/IMG_0002.heic

gphotos upload --album "📌 实验室" /photos/gel.jpg

gphotos upload --album "Trip 2026" --archive /photos/DSC_0001.jpg

gphotos upload --dry-run /photos/IMG_0001.jpg
```

## How it works

1. Validate every path up front; abort before uploading if any is missing.
2. Snapshot the top media keys on the Recently Added view.
3. Feed the files to Google Photos' upload input and wait for the progress
   indicator to finish.
4. Poll Recently Added until the new media keys appear.
5. Fetch metadata for each new key (timestamp, timezone, filename, location).
6. With `--album`, add the new keys to the album (creating it only after
   checking that no album with that title exists) and verify membership.
7. With `--archive`, archive the new items from the main timeline.

## Deduplication

Google Photos deduplicates by content hash. Re-uploading an unmodified file that
already exists is skipped: the result reports `skippedLikely: true` and
`newKeys: []`. To replace an existing photo with corrected EXIF, use
`gphotos edit <key> --rewrite-exif` instead of re-uploading.

## Output

```json
{
  "requested": 2,
  "uploaded": 2,
  "newKeys": ["<mediaKey>", "<mediaKey>"],
  "skippedLikely": false,
  "album": "📌 实验室",
  "albumKey": "<mediaKey>",
  "albumCreated": false,
  "archived": {"gone": ["<mediaKey>"], "stillPresent": []}
}
```

For `--dry-run`, `uploaded` is 0 and `newKeys` is empty; the result only confirms
the files are valid.

## Requirements and limits

- The browser session must be signed in; uploads use the same profile as every
  other browser-backed command.
- Uploads run one batch at a time, serialized by the state-directory lock.
- Very large videos can outlast the page-evaluate timeout; the command polls
  Recently Added instead of holding a single long call, so they usually still
  land, but check for the new key before assuming failure.
- Live Photo pairs should be uploaded as the exported `.jpg`/`.heic` plus `.mov`;
  Google Photos recombines them when both arrive together.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `no such file` | Use absolute or shell-expanded paths; directories are not accepted. |
| `newKeys` empty, `skippedLikely: true` | The exact bytes already exist. Use `edit --rewrite-exif` to change metadata. |
| Album not created | Another album with the same normalized title exists; check the title. |
| Upload progress never completes | Sign in again in ego-browser, then retry; already-uploaded files are skipped by hash. |
