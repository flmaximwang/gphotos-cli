# rate — local aesthetic scoring

`gphotos rate` scores images with **LAION Aesthetic Predictor V2** and maps each
score to a 1–5 star album. Everything runs locally in Python with PyTorch; no
image leaves the machine.

The model is a CLIP ViT-L/14 backbone (`openai/clip-vit-large-patch14`) plus the
LAION linear head (`sac+logos+ava1-l14-linearMSE.pth`, SHA-256 pinned). The
backbone is downloaded once; the head is verified against its checksum.

## Usage

```bash
gphotos rate [dir_or_files...] [options]
gphotos rate --keys <mediaKey> ... [options]
```

| Option | Meaning |
| --- | --- |
| positional paths | Image files or directories (directories expand to supported image files, non-recursive). |
| `--keys KEY ...` | Score cached thumbnails from `<state-dir>/thumbs`. |
| `--model NAME` | Model id; default `laion-aesthetic-v2`. |
| `--thresholds T2,T3,T4,T5` | Four ascending cutoffs (default `4.5,5.2,5.8,6.4`). |
| `--device auto\|mps\|cpu` | Default `auto`: MPS when available, else CPU. |
| `--batch-size N` | Images per forward pass (default 16). |
| `--weights PATH` | Explicit head checkpoint, skipping the download/verify. |
| `--list-models` | Print the model, backbone, weights path, and device support. |

At least one positional path or `--keys` value is required.

## Star mapping

```text
score < T2      → 1★
T2 <= score < T3 → 2★
T3 <= score < T4 → 3★
T4 <= score < T5 → 4★
score >= T5     → 5★
```

Defaults `4.5, 5.2, 5.8, 6.4` are tuned so a 3★ photo is "decent, keep on the
timeline" and 4–5★ is genuinely good. Tighten or loosen with `--thresholds`,
e.g. `--thresholds 4.2,5.0,5.6,6.2` to be stricter.

Rating albums default to `⭐️`, `⭐️⭐️`, … and can be remapped with
`ratingAlbums` in `config.json`:

```json
{"ratingAlbums": {"1": "🗑 备选", "2": "🗑 备选", "3": "⭐️⭐️⭐️", "4": "⭐️⭐️⭐️⭐️", "5": "⭐️⭐️⭐️⭐️⭐️"}}
```

## Output

One JSON document:

```json
{
  "model": "laion-aesthetic-v2",
  "device": "mps",
  "thresholds": [4.5, 5.2, 5.8, 6.4],
  "total": 2,
  "results": [
    {"key": "IMG_0001", "path": "/photos/IMG_0001.jpg", "score": 5.93, "rating": 4, "ratingAlbum": "⭐️⭐️⭐️⭐️", "elapsedMs": 41},
    {"key": "IMG_0002", "path": "/photos/IMG_0002.jpg", "score": 3.12, "rating": 1, "ratingAlbum": "⭐️", "elapsedMs": 38}
  ],
  "grouped": {"putRatings": {"⭐️⭐️⭐️⭐️": ["IMG_0001"], "⭐️": ["IMG_0002"]}, "errors": []}
}
```

Failed images appear in `grouped.errors` with an `error` message; the rest of
the batch still completes.

## Thumbnails

`--keys` reads `<state-dir>/thumbs/<key>.png` (also `.jpg`, `.jpeg`, `.webp`).
Populate the cache first:

```bash
gphotos thumbs --limit 50 <key> ...
gphotos rate --keys <key> ... --thresholds 4.5,5.2,5.8,6.4
```

## Weights cache

| Item | Location |
| --- | --- |
| Default directory | `GPHOTOS_MODEL_DIR`, else `~/.cache/gphotos/models` |
| Backbone | Hugging Face cache for `openai/clip-vit-large-patch14` |
| Head | `sac+logos+ava1-l14-linearMSE.pth` under the model directory |

The first run downloads the backbone (a few GB); later runs are offline.
`--weights` points at a different head file, and `--list-models` prints the
resolved paths.

## Devices

- `auto` (default) uses MPS on Apple Silicon, CPU elsewhere.
- `mps` forces Apple GPU; lower `--batch-size` if memory is tight.
- `cpu` is slower but fully portable.

The first MPS batch includes graph warm-up and looks slower than the rest.

## When to use `classify --rate` instead

`rate` scores files you already have. `classify --rate stars` scores in the same
pass as classification and joins the result with album/archive decisions. Use
`rate` for standalone audits; use `classify` when the rating feeds retention.
