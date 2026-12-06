# download — originals plus EXIF audit

Download whole albums or individual photos at original resolution (never
thumbnails), then verify whether each file still carries the metadata Google
Photos shows.

```bash
gphotos download --album NAME [options]
gphotos download <key...> [options]
```

| Option | Meaning |
| --- | --- |
| `--album NAME` | Exact album title. Duplicate titles are refused with the candidate `albumKey`s. |
| `--album-key KEY` | Target one album by key (resolves duplicates). |
| `--out DIR` / `-o DIR` | Output directory. Default `~/Downloads/gphotos/<album title>` for albums, `~/Downloads/gphotos/photos_<timestamp>` for loose keys. |
| `--limit N` | Download at most N items (useful for spot checks). |
| `--overwrite` | Re-download and overwrite instead of resuming. |
| `--dry-run` | Resolve items, names, and paths; download no bytes. |
| `--no-exif-check` | Skip the local ExifTool audit (enabled by default; needs ExifTool). |

Album mode and positional keys cannot be mixed.

```bash
# Preview an album
gphotos download --album "2025/10/01 国清寺" --dry-run

# Album to a chosen directory, first 10 items
gphotos download --album "2025/10/01 国清寺" --out ~/Downloads/trip --limit 10

# One duplicate album by key
gphotos download --album "Trip" --album-key <mediaKey> --out ~/Downloads/trip

# Specific photos
gphotos download <mediaKey> <mediaKey> --out ~/Downloads/picks
```

## What gets saved

1. Album items are listed and enriched with filename, timestamp, timezone
   offset, camera GPS, location name, and description.
2. The original bytes are fetched through the signed-in session: standard photos
   via authenticated fetch in chunks, videos and Live Photo bundles via their
   pre-signed URLs (curl), because the browser cannot fetch cross-origin media
   directly.
3. A Live Photo `Photos.zip` is unpacked so the still (with full EXIF) and its
   `.mov` companion are saved separately.
4. Magic bytes determine the real extension, so a HEIC named `.jpg` is saved as
   `.heic`.
5. Duplicate filenames inside one album get a short key suffix
   (`image_<key8>.jpeg`).
6. `<out>/download_manifest.json` records every path and audit result; a re-run
   without `--overwrite` resumes by skipping keys already on disk.

## EXIF audit

With ExifTool available, every downloaded file is compared against Google
Photos metadata:

| Status | Meaning |
| --- | --- |
| `ok` | Capture time, camera tags, and camera GPS (when present) are intact and consistent. |
| `warning` | Metadata present but inconsistent: timestamp differs by >120 s, timezone offset differs, GPS differs by >100 m, or ExifTool reports a structural warning. |
| `no_exif` | No shooting EXIF at all and no indication the source was a camera (typical for chat apps, screenshots, web images). |
| `lost` | Camera GPS or core EXIF was stripped, or a camera-like file lost `DateTimeOriginal`. |
| `error` | File unreadable or ExifTool failed. |

Warning codes: `DATETIME_MISMATCH_WITH_GPHOTOS`, `TZ_OFFSET_MISMATCH`,
`GPS_MISMATCH`, `EXIFTOOL_WARNING`, `CAMERA_GPS_LOST`, `EXIF_STRIPPED`,
`DATETIME_LOST`.

Informational notes (`exifNotes`), not failures:

- `MANUAL_LOCATION_NOT_IN_EXIF` — the location was added in Google Photos, which
  never embeds manual locations into originals.
- `DESCRIPTION_NOT_IN_EXIF` — the web description is not written into the file.
- `TZ_OFFSET_MISSING` — `DateTimeOriginal` exists without `OffsetTimeOriginal`.

## Output

```json
{
  "album": {"key": "<mediaKey>", "title": "Trip", "count": 42},
  "outputDir": "~/Downloads/gphotos/Trip",
  "manifestPath": "~/Downloads/gphotos/Trip/download_manifest.json",
  "downloaded": 40,
  "skippedExisting": 2,
  "failedCount": 0,
  "totalBytes": 123456789,
  "items": [{"key": "<mediaKey>", "file": "IMG_0001.jpg", "status": "ok"}],
  "exifAudit": {
    "checked": 42,
    "ok": 38,
    "warning": 2,
    "noExif": 1,
    "lost": 1,
    "error": 0,
    "allCameraExifIntact": false,
    "lostItems": [{"file": "IMG_0002.jpg", "mediaKey": "<mediaKey>", "codes": ["EXIF_STRIPPED"]}],
    "warningItems": []
  }
}
```

Report the album, output directory, manifest path, counts, and every `lost` /
`warning` item by name and code.

## Troubleshooting

- `exiftool not found` — install ExifTool or use `--no-exif-check`;
  downloads still work.
- Duplicate album title — use `--album-key`.
- Downloads stop partway — re-run the same command; completed keys are skipped.
- Files look downscaled — check that `--limit` was not applied and that the
  original download path succeeded; `download` never requests thumbnails.
