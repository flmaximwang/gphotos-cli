# classify — composable classification and rating

`gphotos classify` asks one or more independent questions about each photo,
optionally scores it aesthetically, and emits a JSON **action plan**. It never
mutates the library: apply the plan with `gphotos put`, `gphotos put --document`,
and `gphotos archive`.

There is no `--mode` flag. The old fixed 3D workflow is now spelled as three
independent arguments:

```bash
gphotos classify \
  --classes theme \
  --classes document_type \
  --rate stars \
  --classifier jev \
  --rater laion \
  <target> ...
```

## Arguments

```text
gphotos classify [options] <target...>

  --classes SPEC         repeatable; one question per occurrence
  --rate SPEC            optional rating scale
  --classifier SPEC      jev (default) or jev:<model>
  --rater SPEC           laion (default), jev, jev:<model>, or none
  --threshold FLOAT      group confidence floor, 0..1 (default 0.55)
  --thresholds T2,T3,T4,T5   LAION star cutoffs (default 4.5,5.2,5.8,6.4)
  --keep-min-rating N    timeline floor for portrait/landscape (default 3; >= 1, no upper cap)
  --concurrency N        parallel classifier calls (default 4)
  --timeout N            per-call timeout in seconds (default 30)
  --device auto|mps|cpu  LAION device (default auto)
  --batch-size N         LAION batch size (default 16)
  --weights PATH         explicit LAION checkpoint
  --list-models          print backends, then exit
  --list-presets         print class/rating presets, then exit
```

Defaults can also come from `GPHOTOS_CLASSIFIER` / `GPHOTOS_RATER` in the
environment or dotenv file. If neither `--classes` nor `--rate` is given,
`theme` is used. `--rate` with `--rater none` and no groups is rejected.

`--rater jev:<model>` reuses that model for the combined classifier call when
neither `--classifier` nor `GPHOTOS_CLASSIFIER` selects one. `--keep-min-rating`
accepts any integer `>= 1` (no upper cap), so custom rating scales with more
than five labels can use larger floors.

## Targets

| Target | Resolution |
| --- | --- |
| media key (`<mediaKey>`) | `<state-dir>/thumbs/<key>.{png,jpg,jpeg,webp}`; missing file → per-item error |
| image file | used directly; `Path.stem` becomes the key |
| directory | every image file directly inside it, sorted |

Generate missing thumbnails first:

```bash
gphotos thumbs <key> ...
```

## Class groups

Groups are evaluated independently and each returns exactly one label.

### Built-in presets

`theme` — primary subject, with album defaults:

| Label | Album |
| --- | --- |
| `lab` | `📌 实验室` |
| `food_home` | `📌吃饭` |
| `food_restaurant` | `📌餐馆` |
| `selfie` | `📌自拍` |
| `group_photo` | `📌合影` |
| `portrait` | `📌肖像` |
| `appearance` | `📌形象` |
| `animal` | `📌动物` |
| `plant` | `📌植物` |
| `object` | `📌器物` |
| `anecdote` | `📌轶事` |
| `landscape` | `📌风景` |
| `cover` | `📌封面` |
| `document` | — (routes to the document action) |

`document_type` — Google Photos document categories, `none` when the photo is
not a document: `Books & magazines`, `Event information`, `Identity`, `Notes`,
`Payment methods`, `Receipts`, `Recipes & menus`, `Social`.

`legacy` — `lab`, `selfie`, `food`, `other`; `basic` — a smaller subject group.

### Inline groups

```bash
# Named labels
gphotos classify --classes mood=happy,calm,sad <target>

# Named labels with descriptions
gphotos classify --classes "mood=happy:smiling|calm:quiet scene|sad:tearful"

# Unnamed labels get an automatic group_N name
gphotos classify --classes cat,dog,other <target>
```

Inline groups have no album mapping and no special retention rules; they only
produce labels. The group name `__rating__` is reserved.

### Config-defined groups

`classGroups` in `config.json`:

```json
{
  "classGroups": {
    "mood": {
      "name": "mood",
      "instructions": "Classify the emotional tone of `photo`.",
      "criteria": {
        "happy": "Smiling, celebratory, playful scene.",
        "calm": "Quiet, still, or restful scene.",
        "sad": "Sombre, tearful, or gloomy scene."
      },
      "albums": {"happy": "😄开心", "calm": "🍃平静"},
      "threshold": 0.6,
      "skipRatingLabels": [],
      "keepTimelineLabels": [],
      "alwaysKeepTimelineLabels": [],
      "documentLabels": [],
      "documentGroup": false
    }
  }
}
```

- `criteria` (label → description) or `labels` (list) is required.
- `albums` maps a label to an album; unmapped labels are classification-only.
- `skipRatingLabels` are never sent to the rater.
- `keepTimelineLabels` stay on the timeline at or above `--keep-min-rating`.
- `alwaysKeepTimelineLabels` stay regardless of rating.
- `documentLabels` route the item through the document action.
- `documentGroup: true` makes this group the source of native document types.
- `threshold` overrides `--threshold` for this group.

## Rating

`--rate` accepts:

| Form | Meaning |
| --- | --- |
| `stars`, `1-5`, `aesthetic` | default 1–5 scale |
| `stars:4.5,5.2,5.8,6.4` | 1–5 scale with explicit cutoffs |
| `4.5,5.2,5.8,6.4` | bare cutoffs |
| `keep` | a `ratingGroups` entry from config |
| `name=1:⭐️,2:⭐⭐,3:⭐⭐⭐` | inline label/album mapping |

Cutoffs map a LAION score to stars: `< T2` → 1, `< T3` → 2, `< T4` → 3,
`< T5` → 4, else 5.

`ratingGroups` entries support `labels`, `albums`, `thresholds`, `criteria`, and
`minKeepRating`. `labels` is a list of label names (a `{label: description}`
mapping is also accepted and becomes the criteria). Albums not overridden in
`albums` inherit the global `ratingAlbums` mapping by position:

```json
{
  "ratingGroups": {
    "keep": {
      "labels": ["reject", "weak", "ok", "good", "great"],
      "albums": {"1": "🗑 备选", "2": "🗑 备选", "4": "⭐️⭐️⭐️⭐️"},
      "thresholds": "4.2,5.0,5.6,6.2",
      "minKeepRating": 3
    }
  }
}
```

Raters:

- `laion` — local LAION Aesthetic Predictor V2 (default). Continuous score plus
  stars. Loads the CLIP backbone once per run.
- `jev` — asks the vision classifier for an expected 1–5 score; no local model.
  `jev:<model>` pins the model used for that combined call.
- `none` — disable rating (valid if at least one class group remains).

Rating is skipped automatically for labels in `skipRatingLabels` (`cover`,
`document` for the theme preset) and for any non-`none` document answer.

## Output

One JSON document on stdout:

```json
{
  "classifier": {"name": "jev", "model": "…", "endpoint": "…"},
  "rater": {"name": "laion", "model": "laion-aesthetic-v2", "device": "mps"},
  "threshold": 0.55,
  "keepMinRating": 3,
  "classes": [{"name": "theme", "labels": ["…"], "albums": {"…": "…"}}],
  "rate": {"name": "stars", "thresholds": [4.5, 5.2, 5.8, 6.4], "maxRating": 5},
  "total": 2,
  "results": [
    {
      "key": "<mediaKey>",
      "path": "/…/thumbs/<mediaKey>.png",
      "action": "put",
      "classes": {
        "theme": {"label": "landscape", "confidence": 0.91, "probabilities": {"landscape": 0.91}},
        "document_type": {"label": "none", "confidence": 0.97, "probabilities": {"none": 0.97}}
      },
      "theme": "landscape",
      "rating": 4,
      "ratingAlbum": "⭐️⭐️⭐️⭐️",
      "documentType": null,
      "albums": ["📌风景", "⭐️⭐️⭐️⭐️"],
      "keepOnTimeline": true,
      "shouldArchive": false,
      "elapsedMs": 812
    }
  ],
  "grouped": {
    "putByAlbum": {"📌风景": ["<mediaKey>"], "⭐️⭐️⭐️⭐️": ["<mediaKey>"]},
    "putByGroup": {"theme": {"landscape": ["<mediaKey>"]}},
    "putRatings": {"⭐️⭐️⭐️⭐️": ["<mediaKey>"]},
    "documents": {},
    "keepOnTimeline": ["<mediaKey>"],
    "archive": [],
    "confirm": [],
    "errors": []
  }
}
```

### Actions

| `action` | Meaning | Mutations to run |
| --- | --- | --- |
| `put` | Place in `albums`; archive when `shouldArchive` | `put --album A` then `archive --allow-no-album` if archived |
| `document` | Native document category in `documentType`; always archived | `put --document TYPE` |
| `rate` | Rating only, no class groups | `put --album <ratingAlbum> --no-archive`, keep timeline |
| `confirm` | Low confidence or a failed rating; nothing planned | review, then classify again or place manually |
| `error` | Target unreadable/unclassifiable | inspect `error` |

`confirmReason` says why a result needs a human: `low_confidence`,
`food_home_vs_restaurant`, or `rating_error`. When the LAION rater fails for a
photo that needed a rating, the result is `action: confirm`,
`shouldArchive: false`, `rating: null`, and `ratingError: "<message>"` — a
failed rating is never silently archived.

### Retention

- `cover` → `keepOnTimeline: true`, never archived; put with `--no-archive`.
- `portrait`/`landscape` with `rating >= keepMinRating` → kept.
- any other theme with an album → `shouldArchive: true`.
- document → `shouldArchive: true`, albums cleared, rating skipped.

## Applying the plan

```bash
# Keep favorites on the timeline
gphotos put --album "📌肖像" --no-archive <mediaKey>
gphotos put --album "📌风景" --no-archive <mediaKey>

# Place and archive the rest
gphotos put --album "📌吃饭" <mediaKey>
gphotos archive --allow-no-album <mediaKey>

# Document categories
gphotos put --document "Receipts" <mediaKey>
```

`put --album` archives by default; pass `--no-archive` whenever
`keepOnTimeline` is true. `archive` needs `--allow-no-album` for photos that are
not in a managed album.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Plan produced (some items may still be `error`/`confirm`) |
| `1` | Every result failed |
| `2` | Invalid arguments, unreadable config, or classifier setup failure |

## Troubleshooting

- `image not found` — the key has no cached thumbnail; run `gphotos thumbs`.
- `classify: … not configured` — the JEV endpoint/credentials are missing;
  `--list-models` shows the configured state.
- `unknown rating spec` — the value matched no preset, threshold list, or
  `ratingGroups` key; `--list-presets` prints valid names.
- `--thresholds requires --rate` — add `--rate stars` or drop `--thresholds`.
- Slow first run — the CLIP backbone is downloaded once into
  `GPHOTOS_MODEL_DIR`; later runs reuse it.
