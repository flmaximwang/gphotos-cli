"""Composable ``gphotos classify`` engine.

The old ``--mode 3d`` switch is gone: callers compose *class groups*
(``--classes``, repeatable), an optional *rating scale* (``--rate``), the
classifier backend (``--classifier``) and the rater backend (``--rater``).
Any number of groups can be combined, and custom groups/ratings can be defined
inline or in ``config.json``.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import replace
from pathlib import Path
from typing import Any, Iterable

from .classifiers import (
    DEFAULT_CLASSIFIER,
    DEFAULT_GROUP_THRESHOLD,
    BaseRater,
    ClassGroup,
    MultiGroupClassification,
    RatingSpec,
    create_classifier,
    list_class_presets,
    list_classifiers,
    list_rating_presets,
    parse_class_group,
    parse_rating_spec,
)
from .config import (
    apply_proxy_env,
    load_config,
    load_dotenv,
    resolve_env_file,
    resolve_state_dir,
    resolve_thumb_dir,
)
from .rate import (
    CLIP_MODEL_ID,
    DEFAULT_THRESHOLDS,
    LAION_MODEL_ID,
    LaionAestheticRater,
    parse_thresholds,
)

IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".heic")
DEFAULT_RATER = "laion"
RATER_NAMES = ("laion", "jev", "none")


# ---------------------------------------------------------------------------
# Rater adapters
# ---------------------------------------------------------------------------


class LaionRater(BaseRater):
    """Lazy adapter around :class:`LaionAestheticRater`."""

    rater_name = "laion"
    kind = "continuous"

    def __init__(
        self,
        *,
        model: str = LAION_MODEL_ID,
        device: str = "auto",
        batch_size: int = 16,
        weights: str | Path | None = None,
    ) -> None:
        self.model = model
        self._device_preference = device
        self.batch_size = batch_size
        self.weights = weights
        self._rater: LaionAestheticRater | None = None

    @property
    def device(self) -> str:
        if self._rater is not None:
            return self._rater.device
        return self._device_preference

    def rate(
        self,
        items: list[tuple[str, Path]],
        *,
        rating_spec: RatingSpec,
    ) -> list[dict[str, Any]]:
        if self._rater is None:
            self._rater = LaionAestheticRater(
                device=self._device_preference,
                weights=self.weights,
                model_id=self.model,
            )
        return self._rater.rate_paths(
            items,
            thresholds=rating_spec.thresholds,
            rating_albums=rating_spec.albums,
            batch_size=self.batch_size,
        )

    def describe(self) -> dict[str, Any]:
        return {
            "name": self.rater_name,
            "kind": self.kind,
            "model": self.model,
            "backbone": CLIP_MODEL_ID,
            "device": self._device_preference,
            "description": "LAION Aesthetic Predictor V2 (CLIP ViT-L/14 + linear MLP)",
        }


class JevRater(BaseRater):
    """Marker rater: JEV ratings ride along with the classifier call."""

    rater_name = "jev"
    kind = "llm"

    def __init__(self, model: str | None = None) -> None:
        self.model = model

    def rate(
        self,
        items: list[tuple[str, Path]],
        *,
        rating_spec: RatingSpec,
    ) -> list[dict[str, Any]]:
        raise RuntimeError("JEV ratings are produced inside JevClassifier.classify_groups")

    def describe(self) -> dict[str, Any]:
        return {
            "name": self.rater_name,
            "kind": self.kind,
            "model": self.model or "jev-latest",
            "description": "JEV `/v1/systemone` rating question (single call per image)",
        }


def parse_rater_spec(spec: str | None) -> tuple[str, str | None]:
    """Resolve ``--rater`` into ``(kind, model_or_none)``."""
    raw = (spec or DEFAULT_RATER).strip()
    low = raw.lower()

    if low in ("", "laion", "laion-v2", LAION_MODEL_ID):
        return "laion", LAION_MODEL_ID
    if low in ("none", "off"):
        return "none", None
    if low == "jev":
        return "jev", None

    for separator in (":", "/"):
        if separator in raw:
            head, tail = raw.split(separator, 1)
            head_low = head.strip().lower()
            tail = tail.strip() or None
            if head_low in ("laion", "laion-v2", LAION_MODEL_ID):
                if tail and tail.lower() not in (LAION_MODEL_ID, "laion", "laion-v2"):
                    raise ValueError(
                        f"unknown LAION rater model {tail!r} (supported: {LAION_MODEL_ID})"
                    )
                return "laion", LAION_MODEL_ID
            if head_low == "jev":
                return "jev", tail
            raise ValueError(
                f"unknown rater {head_low!r} in {spec!r} (supported: {', '.join(RATER_NAMES)})"
            )

    raise ValueError(
        f"cannot resolve rater {spec!r} (supported: laion, laion:{LAION_MODEL_ID}, "
        "jev, jev:<model>, none)"
    )


def _build_classifier(
    model_spec: str,
    *,
    timeout: int,
    dotenv: dict[str, str],
    env_path: Path,
):
    return create_classifier(
        model_spec=model_spec,
        timeout=timeout,
        dotenv=dotenv,
        env_path=env_path,
    )


def _build_rater(
    kind: str,
    model: str | None,
    *,
    device: str,
    batch_size: int,
    weights: str | Path | None,
) -> BaseRater | None:
    if kind == "laion":
        return LaionRater(
            model=model or LAION_MODEL_ID,
            device=device,
            batch_size=batch_size,
            weights=weights,
        )
    if kind == "jev":
        return JevRater(model)
    if kind == "none":
        return None
    raise ValueError(f"unknown rater kind {kind!r}")


# ---------------------------------------------------------------------------
# Target resolution
# ---------------------------------------------------------------------------


def _iter_image_files(directory: Path) -> list[Path]:
    return sorted(
        (
            child
            for child in directory.iterdir()
            if child.is_file() and child.suffix.lower() in IMAGE_EXTENSIONS
        ),
        key=lambda path: path.name.lower(),
    )


def _find_thumb(thumb_dir: Path, key: str) -> Path | None:
    for extension in IMAGE_EXTENSIONS:
        candidate = thumb_dir / f"{key}{extension}"
        if candidate.is_file():
            return candidate.resolve()
    direct = thumb_dir / key
    return direct.resolve() if direct.is_file() else None


def resolve_targets(
    raw_targets: Iterable[str],
    *,
    thumb_dir: Path,
) -> list[tuple[str, Path]]:
    """Expand files/directories/thumbnail keys into ordered ``(key, path)`` pairs."""
    resolved: list[tuple[str, Path]] = []
    for value in raw_targets:
        path = Path(value).expanduser()
        if path.is_dir():
            for child in _iter_image_files(path):
                resolved.append((child.stem, child.resolve()))
            continue
        if path.is_file():
            resolved.append((path.stem, path.resolve()))
            continue

        looks_like_path = (
            path.is_absolute()
            or os.sep in value
            or (os.altsep is not None and os.altsep in value)
            or path.suffix.lower() in IMAGE_EXTENSIONS
        )
        if looks_like_path:
            resolved.append((path.stem, path))
            continue

        found = _find_thumb(thumb_dir, value)
        if found is not None:
            resolved.append((value, found))
        else:
            resolved.append((value, thumb_dir / f"{value}.png"))
    return resolved


# ---------------------------------------------------------------------------
# Decision logic
# ---------------------------------------------------------------------------


def _should_skip_rating(
    classification: MultiGroupClassification | None,
    groups: list[ClassGroup],
) -> bool:
    if classification is None:
        # Rating-only runs have no class decision that could ask us to skip.
        return False
    for group in groups:
        answer = classification.answers.get(group.name)
        if answer is None:
            continue
        if answer.choice in group.skip_rating_labels:
            return True
        if group.document_group and answer.choice != "none":
            return True
    return False


def _document_type(
    classification: MultiGroupClassification,
    groups: list[ClassGroup],
) -> tuple[str | None, float | None]:
    for group in groups:
        if not group.document_group:
            continue
        answer = classification.answers.get(group.name)
        if answer is None:
            continue
        if answer.choice and answer.choice != "none":
            return answer.choice, round(answer.confidence, 4)
        candidates = [label for label in group.labels if label != "none"]
        if not candidates:
            continue
        best = max(candidates, key=lambda label: answer.probabilities.get(label, 0.0))
        return best, round(float(answer.probabilities.get(best, 0.0)), 4)
    return None, None


def _food_ambiguity(
    group: ClassGroup,
    answer,
    threshold: float,
) -> bool:
    if answer.choice not in ("food_home", "food_restaurant"):
        return False
    food_labels = [label for label in group.labels if label.startswith("food_")]
    if len(food_labels) < 2:
        return False
    total = sum(float(answer.probabilities.get(label, 0.0)) for label in food_labels)
    return total >= threshold


def build_result(
    *,
    key: str,
    path: Path,
    groups: list[ClassGroup],
    classification: MultiGroupClassification | None,
    rating_info: dict[str, Any] | None,
    rating_spec: RatingSpec | None,
    threshold: float,
    keep_min_rating: int,
    elapsed_ms: int,
    error: str | None = None,
) -> dict[str, Any]:
    """Turn one classification/rating into the public per-image result dict."""
    if error is not None:
        return {
            "key": key,
            "path": str(path),
            "action": "error",
            "error": error,
            "elapsedMs": elapsed_ms,
        }

    answers = classification.answers if classification is not None else {}
    classes_payload: dict[str, Any] = {}
    low_confidence: list[tuple[ClassGroup, Any]] = []
    is_document = False
    document_group_document = False

    for group in groups:
        answer = answers.get(group.name)
        if answer is None:
            continue
        group_threshold = group.effective_threshold(threshold)
        below = answer.confidence < group_threshold
        classes_payload[group.name] = {
            "label": answer.choice,
            "confidence": round(float(answer.confidence), 4),
            "probabilities": {
                label: round(float(value), 4)
                for label, value in answer.probabilities.items()
            },
            "album": group.album_for(answer.choice),
            "threshold": group_threshold,
            "belowThreshold": below,
            "skippedRating": answer.choice in group.skip_rating_labels,
        }
        if below:
            low_confidence.append((group, answer))
        if answer.choice in group.document_labels:
            is_document = True
        if group.document_group and answer.choice != "none":
            document_group_document = True

    skip_rating = bool(groups) and (
        _should_skip_rating(classification, groups) or document_group_document
    )

    rating: int | None = None
    rating_confidence: float | None = None
    rating_expected: float | None = None
    rating_album: str | None = None
    rating_score: float | None = None
    rating_source: str | None = None

    if not skip_rating and rating_info is not None:
        raw_rating = rating_info.get("rating")
        if raw_rating is not None and rating_spec is not None:
            try:
                value = int(raw_rating)
            except (TypeError, ValueError):
                value = None
            if value is not None:
                rating = max(1, min(rating_spec.max_rating, value))
                rating_album = rating_spec.album_for(rating)
        confidence = rating_info.get("confidence")
        rating_confidence = (
            round(float(confidence), 4) if confidence is not None else None
        )
        expected = rating_info.get("expected")
        rating_expected = round(float(expected), 2) if expected is not None else None
        score = rating_info.get("score")
        rating_score = round(float(score), 4) if score is not None else None
        rating_source = rating_info.get("source")

    # Document action: resolve the native Google Photos document category.
    document_type: str | None = None
    document_type_confidence: float | None = None
    if (is_document or document_group_document) and classification is not None:
        document_type, document_type_confidence = _document_type(classification, groups)
        document_type = document_type or "Notes"

    # Timeline retention.
    keep_on_timeline = False
    if not (is_document or document_group_document):
        for group in groups:
            answer = answers.get(group.name)
            if answer is not None and answer.choice in group.always_keep_timeline_labels:
                keep_on_timeline = True
        for group in groups:
            answer = answers.get(group.name)
            if (
                answer is not None
                and answer.choice in group.keep_timeline_labels
                and rating is not None
                and rating >= keep_min_rating
            ):
                keep_on_timeline = True

    # Albums, in group order, then the rating album.
    albums: list[str] = []
    for group in groups:
        answer = answers.get(group.name)
        if answer is None or group.document_group:
            continue
        album = group.album_for(answer.choice)
        if album and album not in albums:
            albums.append(album)
    if rating_album and rating_album not in albums:
        albums.append(rating_album)

    confirm_reason: str | None = None
    if low_confidence:
        action = "confirm"
        food_conflict = any(
            _food_ambiguity(group, answer, threshold)
            for group, answer in low_confidence
        )
        confirm_reason = "food_home_vs_restaurant" if food_conflict else "low_confidence"
    elif (
        not skip_rating
        and rating_spec is not None
        and rating_info is not None
        and rating_info.get("error")
    ):
        # A failed rating must never silently archive the photo.
        action = "confirm"
        confirm_reason = "rating_error"
    elif is_document or document_group_document:
        action = "document"
        keep_on_timeline = False
        albums = []
    elif not groups:
        action = "rate"
        keep_on_timeline = True
    else:
        action = "put"

    suggested_albums = list(albums)
    if action == "confirm":
        albums = []
    if action == "document":
        albums = []

    should_archive = False
    if action == "document":
        should_archive = True
    elif action == "put":
        should_archive = (not keep_on_timeline) and bool(albums)
    elif action in ("confirm", "rate", "error"):
        should_archive = False

    primary_name = groups[0].name if groups else None
    primary = classes_payload.get(primary_name) if primary_name else None

    result: dict[str, Any] = {
        "key": key,
        "path": str(path),
        "provider": classification.provider if classification is not None else None,
        "model": classification.model if classification is not None else None,
        "size": classification.size if classification is not None else None,
        "classes": classes_payload,
        "theme": primary["label"] if primary else None,
        "themeConfidence": primary["confidence"] if primary else None,
        "rating": rating,
        "ratingConfidence": rating_confidence,
        "ratingExpected": rating_expected,
        "ratingScore": rating_score,
        "ratingAlbum": rating_album,
        "ratingSource": rating_source,
        "documentType": document_type,
        "documentTypeConfidence": document_type_confidence,
        "albums": albums,
        "suggestedAlbums": suggested_albums,
        "keepOnTimeline": keep_on_timeline,
        "shouldArchive": should_archive,
        "action": action,
        "confirmReason": confirm_reason,
        "elapsedMs": elapsed_ms,
    }
    return result


# ---------------------------------------------------------------------------
# Per-image worker
# ---------------------------------------------------------------------------


def _classify_one(
    classifier,
    key: str,
    path: Path,
    groups: list[ClassGroup],
    rating_spec: RatingSpec | None,
) -> dict[str, Any]:
    started = time.perf_counter()
    if not path.is_file():
        return {
            "key": key,
            "path": str(path),
            "classification": None,
            "error": f"image not found: {path}",
            "elapsedMs": 0,
        }
    try:
        classification = classifier.classify_groups(
            path, groups, rating_spec=rating_spec
        )
        return {
            "key": key,
            "path": str(path),
            "classification": classification,
            "error": None,
            "elapsedMs": int((time.perf_counter() - started) * 1000),
        }
    except Exception as exc:  # noqa: BLE001 - report per image
        return {
            "key": key,
            "path": str(path),
            "classification": None,
            "error": str(exc),
            "elapsedMs": int((time.perf_counter() - started) * 1000),
        }


# ---------------------------------------------------------------------------
# Grouped output
# ---------------------------------------------------------------------------


def group_results(results: list[dict[str, Any]]) -> dict[str, Any]:
    grouped: dict[str, Any] = {
        "putByAlbum": {},
        "putByGroup": {},
        "putRatings": {},
        "documents": {},
        "archive": [],
        "keepOnTimeline": [],
        "confirm": [],
        "errors": [],
    }

    for result in results:
        action = result.get("action")
        key = result["key"]
        if action == "put":
            for album in result.get("albums") or []:
                grouped["putByAlbum"].setdefault(album, []).append(key)
            for group_name, info in (result.get("classes") or {}).items():
                grouped["putByGroup"].setdefault(group_name, {}).setdefault(
                    info["label"], []
                ).append(key)
            if result.get("ratingAlbum"):
                grouped["putRatings"].setdefault(result["ratingAlbum"], []).append(key)
            if result.get("keepOnTimeline"):
                grouped["keepOnTimeline"].append(key)
            else:
                grouped["archive"].append(key)
        elif action == "document":
            document_type = result.get("documentType") or "Notes"
            grouped["documents"].setdefault(document_type, []).append(key)
        elif action == "confirm":
            grouped["confirm"].append(key)
        elif action == "rate":
            if result.get("ratingAlbum"):
                grouped["putRatings"].setdefault(result["ratingAlbum"], []).append(key)
            grouped["keepOnTimeline"].append(key)
        else:
            grouped["errors"].append(key)

    return grouped


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_classify_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="gphotos classify",
        description=(
            "Compose visual class groups and rating scales for Google Photos "
            "thumbnails or local images."
        ),
    )
    parser.add_argument(
        "targets",
        nargs="*",
        help="mediaKeys, local image paths, or directories of images",
    )
    parser.add_argument(
        "--classes",
        action="append",
        default=None,
        metavar="SPEC",
        help=(
            "Class group (repeatable): a preset (theme, document_type, legacy), a "
            "config classGroups key, or inline 'name=label1,label2' / "
            "'name=label1:desc|label2:desc'. Bare 'a,b,c' is auto-named group_N."
        ),
    )
    parser.add_argument(
        "--rate",
        default=None,
        metavar="SPEC",
        help=(
            "Rating scale: stars / 1-5 / aesthetic, 'stars:T2,T3,T4,T5', "
            "'T2,T3,T4,T5', a config ratingGroups key, or inline 'name=1:A,2:B'."
        ),
    )
    parser.add_argument(
        "--classifier",
        default=None,
        metavar="SPEC",
        help=f"Classifier backend (default: {DEFAULT_CLASSIFIER}; e.g. jev, jev:<model>)",
    )
    parser.add_argument(
        "--rater",
        default=None,
        metavar="SPEC",
        help="Rating backend: laion (default), laion:<model>, jev, jev:<model>, none",
    )
    parser.add_argument("--threshold", type=float, default=DEFAULT_GROUP_THRESHOLD)
    parser.add_argument(
        "--thresholds",
        default=None,
        help="Override LAION star cutoffs T2,T3,T4,T5",
    )
    parser.add_argument("--keep-min-rating", type=int, default=None)
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--timeout", type=int, default=30)
    parser.add_argument("--device", choices=("auto", "mps", "cpu"), default="auto")
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--weights", default=None, help="Explicit LAION checkpoint path")
    parser.add_argument(
        "--list-models",
        action="store_true",
        help="Print registered classifiers and raters, then exit",
    )
    parser.add_argument(
        "--list-presets",
        action="store_true",
        help="Print built-in and config-defined class/rating presets, then exit",
    )
    return parser


def _load_config_safe(state_dir: Path) -> dict[str, Any]:
    try:
        config = load_config(state_dir)
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid config.json: {exc}") from exc
    return config if isinstance(config, dict) else {}


def _model_listing(args: argparse.Namespace, dotenv: dict[str, str]) -> dict[str, Any]:
    classifiers = list_classifiers(dotenv)
    jev = next((item for item in classifiers if item.get("provider") == "jev"), {})
    raters = [
        {
            "name": "laion",
            "kind": "continuous",
            "model": LAION_MODEL_ID,
            "backbone": CLIP_MODEL_ID,
            "device": args.device,
            "description": "LAION Aesthetic Predictor V2",
        },
        {
            "name": "jev",
            "kind": "llm",
            "model": "jev-latest",
            "configured": bool(jev.get("configured")),
            "description": "JEV rating question in the classifier call",
        },
        {"name": "none", "kind": "disabled", "description": "Disable rating"},
    ]
    return {
        "defaultClassifier": DEFAULT_CLASSIFIER,
        "defaultRater": DEFAULT_RATER,
        "classifiers": classifiers,
        "raters": raters,
    }


def run_classify(
    argv: list[str],
    *,
    state_dir: Path,
    env_file: str | Path | None = None,
) -> int:
    """``gphotos classify`` entry point.  Prints one JSON document to stdout."""
    parser = build_classify_parser()
    args = parser.parse_args(argv)
    state_dir = Path(state_dir).expanduser()

    env_path = (
        Path(env_file).expanduser() if env_file is not None else resolve_env_file(state_dir)
    )
    dotenv = load_dotenv(env_path) if env_path.is_file() else {}
    apply_proxy_env(dotenv)

    if args.threshold < 0.0 or args.threshold > 1.0:
        parser.error("--threshold must be between 0 and 1")
    if args.concurrency < 1:
        parser.error("--concurrency must be >= 1")
    if args.batch_size < 1:
        parser.error("--batch-size must be >= 1")
    if args.keep_min_rating is not None and args.keep_min_rating < 1:
        parser.error("--keep-min-rating must be >= 1")

    try:
        config = _load_config_safe(state_dir)
    except ValueError as exc:
        parser.error(str(exc))

    if args.list_models:
        print(json.dumps(_model_listing(args, dotenv), ensure_ascii=False))
        return 0

    if args.list_presets:
        output = {
            "classGroups": list_class_presets(config),
            "ratingGroups": list_rating_presets(config),
        }
        print(json.dumps(output, ensure_ascii=False))
        return 0

    classifier_spec = (
        args.classifier
        or os.environ.get("GPHOTOS_CLASSIFIER")
        or dotenv.get("GPHOTOS_CLASSIFIER")
        or DEFAULT_CLASSIFIER
    )
    rater_spec = (
        args.rater
        or os.environ.get("GPHOTOS_RATER")
        or dotenv.get("GPHOTOS_RATER")
        or DEFAULT_RATER
    )

    raw_classes = list(args.classes or [])
    if not raw_classes and args.rate is None:
        raw_classes = ["theme"]

    try:
        groups = [
            parse_class_group(spec, config, index=index)
            for index, spec in enumerate(raw_classes)
        ]
        rating_spec = parse_rating_spec(args.rate, config) if args.rate else None
        rater_kind, rater_model = parse_rater_spec(rater_spec)
        if args.thresholds is not None:
            if rating_spec is None:
                raise ValueError("--thresholds requires --rate")
            rating_spec = replace(
                rating_spec, thresholds=parse_thresholds(args.thresholds)
            )
        if rater_kind == "none":
            if args.rate is not None and not groups:
                raise ValueError("--rater none with --rate would do nothing")
            rating_spec = None
        if (
            rater_kind == "jev"
            and rater_model
            and args.classifier is None
            and not os.environ.get("GPHOTOS_CLASSIFIER")
            and not dotenv.get("GPHOTOS_CLASSIFIER")
        ):
            # ``--rater jev:<model>`` selects the model for the combined call.
            classifier_spec = f"jev:{rater_model}"
        if not groups and rating_spec is None:
            raise ValueError("at least one --classes group or --rate scale is required")
    except ValueError as exc:
        parser.error(str(exc))

    if not args.targets:
        parser.error("at least one mediaKey, image path or directory is required")

    keep_min_rating = (
        args.keep_min_rating
        if args.keep_min_rating is not None
        else (
            rating_spec.min_keep_rating
            if rating_spec is not None
            else int(config.get("keepTimelineMinRating", 3))
        )
    )

    thumb_dir = resolve_thumb_dir(config, state_dir)
    targets = resolve_targets(args.targets, thumb_dir=thumb_dir)
    if not targets:
        parser.error("no image targets found")

    need_classifier = bool(groups) or (
        rating_spec is not None and rater_kind == "jev"
    )
    classifier = None
    if need_classifier:
        try:
            classifier = _build_classifier(
                classifier_spec,
                timeout=args.timeout,
                dotenv=dotenv,
                env_path=env_path,
            )
        except ValueError as exc:
            print(f"classify: {exc}", file=sys.stderr)
            return 2

    rating_for_classifier = rating_spec if rater_kind == "jev" else None

    outcomes: list[dict[str, Any] | None] = [None] * len(targets)
    if classifier is not None:
        max_workers = max(1, min(args.concurrency, len(targets)))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            future_map = {
                pool.submit(
                    _classify_one,
                    classifier,
                    key,
                    path,
                    groups,
                    rating_for_classifier,
                ): index
                for index, (key, path) in enumerate(targets)
            }
            for future in as_completed(future_map):
                outcomes[future_map[future]] = future.result()
    else:
        for index, (key, path) in enumerate(targets):
            if not path.is_file():
                outcomes[index] = {
                    "key": key,
                    "path": str(path),
                    "classification": None,
                    "error": f"image not found: {path}",
                    "elapsedMs": 0,
                }
            else:
                outcomes[index] = {
                    "key": key,
                    "path": str(path),
                    "classification": None,
                    "error": None,
                    "elapsedMs": 0,
                }

    ratings_by_index: dict[int, dict[str, Any]] = {}
    rater: BaseRater | None = None
    if rating_spec is not None and rater_kind == "laion":
        candidates: list[tuple[int, str, Path]] = []
        for index, outcome in enumerate(outcomes):
            assert outcome is not None
            if outcome.get("error"):
                continue
            if _should_skip_rating(outcome.get("classification"), groups):
                continue
            candidates.append((index, outcome["key"], Path(outcome["path"])))

        if candidates:
            try:
                rater = _build_rater(
                    rater_kind,
                    rater_model,
                    device=args.device,
                    batch_size=args.batch_size,
                    weights=args.weights,
                )
                assert rater is not None
                rating_results = rater.rate(
                    [(key, path) for _, key, path in candidates],
                    rating_spec=rating_spec,
                )
            except Exception as exc:  # noqa: BLE001 - report and keep class results
                print(f"classify: rating failed: {exc}", file=sys.stderr)
                rating_results = [
                    {"key": key, "error": str(exc)} for _, key, _ in candidates
                ]

            for (index, _, _), rating_result in zip(candidates, rating_results):
                ratings_by_index[index] = {
                    "rating": rating_result.get("rating"),
                    "confidence": rating_result.get("confidence"),
                    "expected": rating_result.get("expected"),
                    "score": rating_result.get("score"),
                    "album": rating_result.get("ratingAlbum"),
                    "source": "laion",
                    "error": rating_result.get("error"),
                }

    results: list[dict[str, Any]] = []
    for index, outcome in enumerate(outcomes):
        assert outcome is not None
        rating_info = ratings_by_index.get(index)
        if rating_info is not None and rating_info.get("album"):
            rating_info = dict(rating_info)
        elif rating_info is None and rater_kind == "jev" and outcome.get("classification"):
            jev_rating = outcome["classification"].rating
            if jev_rating is not None:
                rating_info = {
                    "rating": jev_rating.rating,
                    "confidence": jev_rating.confidence,
                    "expected": jev_rating.expected,
                    "score": None,
                    "album": (
                        rating_spec.album_for(jev_rating.rating)
                        if rating_spec is not None
                        else None
                    ),
                    "source": "jev",
                    "error": None,
                }

        result = build_result(
            key=outcome["key"],
            path=Path(outcome["path"]),
            groups=groups,
            classification=outcome.get("classification"),
            rating_info=rating_info,
            rating_spec=rating_spec,
            threshold=args.threshold,
            keep_min_rating=keep_min_rating,
            elapsed_ms=int(outcome.get("elapsedMs") or 0),
            error=outcome.get("error"),
        )
        if rating_info is not None and rating_info.get("error"):
            result["ratingError"] = rating_info["error"]
        results.append(result)

    grouped = group_results(results)

    if rater is not None:
        device = getattr(rater, "device", args.device)
    elif rater_kind == "laion":
        device = args.device
    else:
        device = None

    output = {
        "classifier": (
            {
                "name": classifier.provider_name,
                "model": classifier.model,
                "endpoint": classifier.endpoint,
            }
            if classifier is not None
            else None
        ),
        "rater": {
            "name": rater_kind,
            "model": rater_model,
            "device": device,
        },
        "threshold": args.threshold,
        "keepMinRating": keep_min_rating,
        "classes": [group.to_dict() for group in groups],
        "rate": rating_spec.to_dict() if rating_spec is not None else None,
        "total": len(results),
        "results": results,
        "grouped": grouped,
    }
    print(json.dumps(output, ensure_ascii=False))

    if grouped["errors"] and len(grouped["errors"]) == len(results):
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:  # pragma: no cover - CLI shim
    explicit = os.environ.get("GPHOTOS_STATE_DIR")
    return run_classify(
        argv if argv is not None else sys.argv[1:],
        state_dir=resolve_state_dir(explicit),
    )


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
