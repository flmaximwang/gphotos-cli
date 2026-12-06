"""LAION Aesthetic Predictor V2 rater.

Scores images with the LAION aesthetic predictor (CLIP ViT-L/14 image
embeddings followed by a small linear MLP) and maps the continuous score to a
1..5 star rating.

The heavy dependencies (``torch`` and ``transformers``) are imported lazily:
importing this module is cheap and safe on machines without them, while
``LaionAestheticRater`` loads the CLIP backbone and the MLP checkpoint only when
it is instantiated.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any, Iterable, Sequence

import numpy as np
from PIL import Image, ImageOps

from .config import resolve_model_dir, resolve_thumb_dir

LAION_MODEL_ID = "laion-aesthetic-v2"
CLIP_MODEL_ID = "openai/clip-vit-large-patch14"
WEIGHTS_FILENAME = "sac+logos+ava1-l14-linearMSE.pth"
WEIGHTS_SHA256 = "21dd590f3ccdc646f0d53120778b296013b096a035a2718c9cb0d511bff0f1e0"
WEIGHTS_URL = (
    "https://raw.githubusercontent.com/christophschuhmann/"
    "improved-aesthetic-predictor/main/sac%2Blogos%2Bava1-l14-linearMSE.pth"
)

# Four ascending cutoffs mapping a continuous LAION score to 1..5 stars:
#   score < t0 -> 1, < t1 -> 2, < t2 -> 3, < t3 -> 4, otherwise 5
DEFAULT_THRESHOLDS: tuple[float, float, float, float] = (4.5, 5.2, 5.8, 6.4)

RATING_ALBUMS_DEFAULT: dict[int, str] = {
    1: "⭐️",
    2: "⭐️⭐️",
    3: "⭐️⭐️⭐️",
    4: "⭐️⭐️⭐️⭐️",
    5: "⭐️⭐️⭐️⭐️⭐️",
}

CLIP_IMAGE_SIZE = 224
CLIP_MEAN = (0.48145466, 0.4578275, 0.40821073)
CLIP_STD = (0.26862954, 0.26130258, 0.27577711)

IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".heic")

_BICUBIC = getattr(Image, "Resampling", Image).BICUBIC

# ``torch`` is optional at import time.  Keeping the import guarded lets this
# module (and the CLI's ``--list-models`` path) work on a machine where the ML
# stack is not installed yet.
try:  # pragma: no cover - exercised only when torch is installed
    import torch as _torch
    from torch import nn as _nn

    _TORCH_IMPORT_ERROR: Exception | None = None
except Exception as _exc:  # pragma: no cover - depends on environment
    _torch = None  # type: ignore[assignment]
    _nn = None  # type: ignore[assignment]
    _TORCH_IMPORT_ERROR = _exc


if _nn is not None:  # pragma: no cover - requires torch

    class AestheticMLP(_nn.Module):
        """Linear aesthetic head shipped with the LAION V2 checkpoint.

        The upstream checkpoint was trained with dropout; in ``eval()`` mode
        dropout is a no-op, so the network is pure linear at inference time.
        """

        def __init__(self, input_size: int = 768) -> None:
            super().__init__()
            self.layers = _nn.Sequential(
                _nn.Linear(input_size, 1024),
                _nn.Dropout(0.2),
                _nn.Linear(1024, 128),
                _nn.Dropout(0.2),
                _nn.Linear(128, 64),
                _nn.Dropout(0.1),
                _nn.Linear(64, 16),
                _nn.Linear(16, 1),
            )

        def forward(self, x):  # noqa: ANN001 - torch.Tensor
            return self.layers(x)

else:

    class AestheticMLP:  # type: ignore[no-redef]
        """Placeholder that raises a helpful error when torch is unavailable."""

        def __init__(self, input_size: int = 768) -> None:
            raise ImportError(
                "PyTorch is required for AestheticMLP; install the project with "
                "`uv sync` (torch>=2.2, transformers>=4.40)."
            ) from _TORCH_IMPORT_ERROR


def preprocess_clip_image(image: Image.Image, size: int = CLIP_IMAGE_SIZE) -> np.ndarray:
    """Convert a PIL image to a normalized CLIP ViT-L/14 CHW float32 tensor.

    Pure Pillow + numpy: EXIF-orient, RGB, bicubic resize of the shorter edge to
    ``size``, center crop to ``size`` x ``size``, scale to [0, 1], then normalize
    with the CLIP mean/std and transpose HWC -> CHW.
    """
    rgb = ImageOps.exif_transpose(image).convert("RGB")
    width, height = rgb.size
    if width <= 0 or height <= 0:
        raise ValueError("image has zero width or height")

    scale = size / float(min(width, height))
    new_width = max(size, int(round(width * scale)))
    new_height = max(size, int(round(height * scale)))
    if (new_width, new_height) != (width, height):
        rgb = rgb.resize((new_width, new_height), _BICUBIC)

    left = (new_width - size) // 2
    top = (new_height - size) // 2
    rgb = rgb.crop((left, top, left + size, top + size))

    array = np.asarray(rgb, dtype=np.float32) / 255.0
    mean = np.asarray(CLIP_MEAN, dtype=np.float32)
    std = np.asarray(CLIP_STD, dtype=np.float32)
    array = (array - mean) / std
    return np.ascontiguousarray(np.transpose(array, (2, 0, 1)), dtype=np.float32)


def parse_thresholds(
    spec: str | Sequence[float],
) -> tuple[float, float, float, float]:
    """Parse and validate four ascending thresholds.

    Accepts a comma/space separated string, a list or a tuple.  Exactly four
    strictly increasing finite numbers are required.
    """
    if isinstance(spec, str):
        raw = spec.replace(";", ",").strip()
        parts: list[str] = []
        for chunk in raw.split(","):
            parts.extend(p for p in chunk.split() if p)
        values: list[Any] = parts
    elif isinstance(spec, (list, tuple)):
        values = list(spec)
    else:
        raise ValueError(f"thresholds must be a string, list or tuple, got {type(spec).__name__}")

    if len(values) != 4:
        raise ValueError(
            f"expected exactly 4 thresholds (T2,T3,T4,T5), got {len(values)}: {spec!r}"
        )
    try:
        numbers = tuple(float(v) for v in values)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"thresholds must be numbers, got {spec!r}") from exc

    for a, b in zip(numbers, numbers[1:]):
        if not a < b:
            raise ValueError(f"thresholds must be strictly ascending, got {numbers!r}")
    return numbers  # type: ignore[return-value]


def score_to_stars(
    score: float, thresholds: tuple[float, float, float, float] = DEFAULT_THRESHOLDS
) -> int:
    """Map a continuous LAION aesthetic score to 1..5 stars.

    With thresholds ``(t2, t3, t4, t5)``: ``score < t2`` -> 1, ``< t3`` -> 2,
    ``< t4`` -> 3, ``< t5`` -> 4, otherwise 5.
    """
    if len(thresholds) != 4:  # pragma: no cover - defensive
        raise ValueError(f"expected 4 thresholds, got {len(thresholds)}")
    t2, t3, t4, t5 = thresholds
    value = float(score)
    if value < t2:
        return 1
    if value < t3:
        return 2
    if value < t4:
        return 3
    if value < t5:
        return 4
    return 5


def select_device(preference: str = "auto") -> str:
    """Resolve ``auto|mps|cpu`` to a concrete torch device string."""
    pref = (preference or "auto").strip().lower()
    if pref not in {"auto", "mps", "cpu"}:
        raise ValueError(f"unknown device {preference!r} (expected auto, mps or cpu)")
    if pref == "cpu":
        return "cpu"

    try:
        import torch
    except ImportError as exc:
        if pref == "mps":
            raise RuntimeError("device 'mps' requested but torch is not installed") from exc
        return "cpu"

    if pref == "mps":
        if not torch.backends.mps.is_available():
            raise RuntimeError("device 'mps' requested but MPS is not available")
        return "mps"
    return "mps" if torch.backends.mps.is_available() else "cpu"


def default_weights_path() -> Path:
    """Return ``<model_dir>/laion-aesthetic-v2/<weights file>``."""
    return resolve_model_dir() / LAION_MODEL_ID / WEIGHTS_FILENAME


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download_weights(
    destination: Path,
    *,
    url: str = WEIGHTS_URL,
    expected_sha256: str = WEIGHTS_SHA256,
    timeout: int = 120,
) -> Path:
    """Download the checkpoint, verify its SHA-256, and atomically place it."""
    destination = Path(destination).expanduser()
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".laion-aesthetic-", suffix=".part", dir=str(destination.parent)
    )
    tmp_path = Path(tmp_name)
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "gphotos-cli/0.1"})
        with os.fdopen(fd, "wb") as fh, urllib.request.urlopen(request, timeout=timeout) as resp:
            shutil.copyfileobj(resp, fh, length=1024 * 1024)
        actual = sha256_file(tmp_path)
        if actual != expected_sha256:
            raise RuntimeError(
                "downloaded LAION weights failed SHA-256 verification: "
                f"expected {expected_sha256}, got {actual} ({url})"
            )
        os.replace(tmp_path, destination)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return destination


def resolve_weights_path(explicit: str | Path | None = None) -> Path:
    """Resolve the checkpoint path, downloading it when necessary."""
    if explicit is not None:
        path = Path(explicit).expanduser()
        if not path.is_file():
            raise FileNotFoundError(f"LAION weights file not found: {path}")
        return path

    destination = default_weights_path()
    if destination.is_file():
        return destination
    return download_weights(destination)


class LaionAestheticRater:
    """CLIP ViT-L/14 + linear MLP aesthetic scorer.

    Torch and transformers are imported in ``__init__`` so merely importing
    this module costs nothing.
    """

    def __init__(
        self,
        *,
        device: str = "auto",
        weights: str | Path | None = None,
        model_id: str = LAION_MODEL_ID,
    ) -> None:
        self.model_id = model_id
        try:
            import torch  # noqa: F401 - fail before downloading weights
            import transformers  # noqa: F401
        except ImportError as exc:
            raise ImportError(
                "LaionAestheticRater requires torch>=2.2 and transformers>=4.40; "
                "install the project with `uv sync`."
            ) from exc
        self.device = select_device(device)
        self.weights_path = resolve_weights_path(weights)
        self._load()

    def _find_cached_hf_snapshot(self, repo_id: str) -> Path | None:
        hub_cache = os.environ.get("HF_HUB_CACHE")
        if hub_cache:
            base = Path(hub_cache).expanduser()
        elif os.environ.get("HF_HOME"):
            base = Path(os.environ["HF_HOME"]).expanduser() / "hub"
        else:
            base = Path.home() / ".cache" / "huggingface" / "hub"
        snapshots_dir = base / f"models--{repo_id.replace('/', '--')}" / "snapshots"
        if not snapshots_dir.is_dir():
            return None
        candidates: list[tuple[int, float, Path]] = []
        for entry in snapshots_dir.iterdir():
            if not entry.is_dir():
                continue
            if not (entry / "config.json").is_file():
                continue
            has_safetensors = (entry / "model.safetensors").is_file()
            has_bin = (entry / "pytorch_model.bin").is_file()
            if not (has_safetensors or has_bin):
                continue
            try:
                mtime = entry.stat().st_mtime
            except OSError:
                mtime = 0.0
            candidates.append((1 if has_safetensors else 0, mtime, entry))
        if not candidates:
            return None
        candidates.sort(reverse=True)
        return candidates[0][2]

    def _load(self) -> None:
        try:
            import torch
            from transformers import CLIPVisionModelWithProjection
        except ImportError as exc:  # pragma: no cover - depends on environment
            raise ImportError(
                "LaionAestheticRater requires torch>=2.2 and transformers>=4.40; "
                "install the project with `uv sync`."
            ) from exc

        self._torch = torch
        cached_snapshot = self._find_cached_hf_snapshot(CLIP_MODEL_ID)
        if cached_snapshot is not None:
            backbone = CLIPVisionModelWithProjection.from_pretrained(
                str(cached_snapshot), local_files_only=True
            )
        else:
            backbone = CLIPVisionModelWithProjection.from_pretrained(CLIP_MODEL_ID)
        self._backbone = backbone.to(self.device).eval()
        self._mlp = AestheticMLP(768).to(self.device).eval()

        state = torch.load(self.weights_path, map_location="cpu", weights_only=True)
        if isinstance(state, dict) and "state_dict" in state:
            state = state["state_dict"]
        cleaned = {
            (key[len("module.") :] if str(key).startswith("module.") else str(key)): value
            for key, value in state.items()
        }
        self._mlp.load_state_dict(cleaned)

    def _score_images(self, images: Sequence[Image.Image]) -> list[float]:
        arrays = np.stack([preprocess_clip_image(image) for image in images])
        tensor = self._torch.from_numpy(arrays).to(self.device)
        with self._torch.no_grad():
            embeds = self._backbone(pixel_values=tensor).image_embeds
            embeds = embeds / embeds.norm(dim=-1, keepdim=True).clamp_min(1e-12)
            scores = self._mlp(embeds).squeeze(-1)
        return [float(value) for value in scores.detach().to("cpu").tolist()]

    def rate_paths(
        self,
        paths: list[tuple[str, Path]],
        *,
        thresholds: tuple[float, float, float, float] = DEFAULT_THRESHOLDS,
        rating_albums: dict[int, str] | None = None,
        batch_size: int = 16,
    ) -> list[dict[str, Any]]:
        """Score ``(key, path)`` pairs and return one result dict per pair."""
        cutoffs = parse_thresholds(thresholds)
        albums = dict(RATING_ALBUMS_DEFAULT if rating_albums is None else rating_albums)
        pair_list = list(paths)
        batch = max(1, int(batch_size))
        results: list[dict[str, Any]] = []

        for start in range(0, len(pair_list), batch):
            chunk = pair_list[start : start + batch]
            loaded: list[tuple[int, Image.Image]] = []
            pending: dict[int, dict[str, Any]] = {}
            for offset, (key, path_value) in enumerate(chunk):
                index = start + offset
                began = time.perf_counter()
                try:
                    with Image.open(path_value) as image:
                        image.load()
                        loaded.append(
                            (index, ImageOps.exif_transpose(image).convert("RGB"))
                        )
                except Exception as exc:  # noqa: BLE001 - report per file
                    pending[index] = {
                        "key": key,
                        "path": str(path_value),
                        "score": None,
                        "rating": None,
                        "ratingAlbum": None,
                        "error": str(exc),
                        "elapsedMs": int((time.perf_counter() - began) * 1000),
                    }

            chunk_scores: dict[int, float] = {}
            inference_started = time.perf_counter()
            if loaded:
                try:
                    values = self._score_images([image for _, image in loaded])
                    for (index, _), value in zip(loaded, values):
                        chunk_scores[index] = value
                except Exception as exc:  # noqa: BLE001 - report per batch
                    for index, _ in loaded:
                        key, path_value = chunk[index - start]
                        pending[index] = {
                            "key": key,
                            "path": str(path_value),
                            "score": None,
                            "rating": None,
                            "ratingAlbum": None,
                            "error": str(exc),
                            "elapsedMs": 0,
                        }
                finally:
                    for _, image in loaded:
                        try:
                            image.close()
                        except Exception:  # noqa: BLE001 - best effort
                            pass

            for offset, (key, path_value) in enumerate(chunk):
                index = start + offset
                if index in chunk_scores:
                    score = chunk_scores[index]
                    rating = score_to_stars(score, cutoffs)
                    results.append(
                        {
                            "key": key,
                            "path": str(path_value),
                            "score": round(score, 4),
                            "rating": rating,
                            "ratingAlbum": albums.get(rating),
                            "elapsedMs": max(
                                1,
                                int(
                                    (time.perf_counter() - inference_started)
                                    * 1000
                                    / max(1, len(loaded))
                                ),
                            ),
                        }
                    )
                else:
                    results.append(pending[index])

        return results


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _expand_targets(raw: Iterable[str]) -> list[Path]:
    expanded: list[Path] = []
    for value in raw:
        path = Path(value).expanduser()
        if path.is_dir():
            children = [
                child
                for child in path.iterdir()
                if child.is_file() and child.suffix.lower() in IMAGE_EXTENSIONS
            ]
            expanded.extend(sorted(children, key=lambda p: p.name.lower()))
        else:
            expanded.append(path)
    return expanded


def _find_thumb(thumb_dir: Path, key: str) -> Path | None:
    for ext in IMAGE_EXTENSIONS:
        candidate = thumb_dir / f"{key}{ext}"
        if candidate.is_file():
            return candidate.resolve()
    direct = thumb_dir / key
    return direct.resolve() if direct.is_file() else None


def _load_config_safe(state_dir: Path) -> dict[str, Any]:
    from .config import load_config

    try:
        return load_config(state_dir)
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError as exc:
        raise SystemExit(f"rate: invalid config.json: {exc}") from exc


def _normalize_model_id(spec: str | None) -> str:
    value = (spec or LAION_MODEL_ID).strip()
    if value in {"laion", "laion-v2", LAION_MODEL_ID}:
        return LAION_MODEL_ID
    raise ValueError(
        f"unknown aesthetic model {spec!r} (supported: {LAION_MODEL_ID})"
    )


def build_rate_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="gphotos rate",
        description="Rate images with the LAION Aesthetic Predictor V2.",
    )
    parser.add_argument("targets", nargs="*", help="Image files and/or directories of images")
    parser.add_argument("--keys", nargs="+", default=[], help="Thumbnail keys resolved against thumbDir")
    parser.add_argument("--model", default=LAION_MODEL_ID, help=f"Aesthetic model id (default: {LAION_MODEL_ID})")
    parser.add_argument(
        "--thresholds",
        default=None,
        help="Star cutoffs T2,T3,T4,T5 (default: 4.5,5.2,5.8,6.4)",
    )
    parser.add_argument("--device", choices=("auto", "mps", "cpu"), default="auto")
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--weights", default=None, help="Explicit path to the LAION MLP checkpoint")
    parser.add_argument("--list-models", action="store_true", help="List registered aesthetic models")
    return parser


def run_rate(argv: list[str], *, state_dir: Path) -> int:
    """``gphotos rate`` entry point.  Prints one JSON document to stdout."""
    parser = build_rate_parser()
    args = parser.parse_args(argv)
    state_dir = Path(state_dir).expanduser()

    try:
        model_id = _normalize_model_id(args.model)
        thresholds = (
            parse_thresholds(args.thresholds) if args.thresholds else DEFAULT_THRESHOLDS
        )
    except ValueError as exc:
        parser.error(str(exc))

    if args.list_models:
        output = {
            "default": model_id,
            "models": [
                {
                    "id": model_id,
                    "backbone": CLIP_MODEL_ID,
                    "weightsFile": WEIGHTS_FILENAME,
                    "weightsSha256": WEIGHTS_SHA256,
                    "weightsUrl": WEIGHTS_URL,
                    "thresholds": list(thresholds),
                }
            ],
        }
        print(json.dumps(output, ensure_ascii=False))
        return 0

    if args.batch_size < 1:
        parser.error("--batch-size must be >= 1")

    config = _load_config_safe(state_dir)
    pairs: list[tuple[str, Path]] = []

    for path in _expand_targets(args.targets):
        if not path.is_file():
            print(f"rate: no such file: {path}", file=sys.stderr)
            continue
        pairs.append((path.stem, path.resolve()))

    if args.keys:
        from .config import resolve_thumb_dir

        thumb_dir = resolve_thumb_dir(config, state_dir)
        for key in args.keys:
            found = _find_thumb(thumb_dir, key)
            if found is None:
                print(f"rate: thumbnail not found for key {key!r} in {thumb_dir}", file=sys.stderr)
                continue
            pairs.append((key, found))

    if not pairs:
        parser.error("at least one image path, directory or --keys entry is required")

    try:
        rater = LaionAestheticRater(
            device=args.device, weights=args.weights, model_id=model_id
        )
    except (ImportError, RuntimeError, FileNotFoundError, ValueError) as exc:
        print(f"rate: {exc}", file=sys.stderr)
        return 2

    results = rater.rate_paths(
        pairs,
        thresholds=thresholds,
        rating_albums=RATING_ALBUMS_DEFAULT,
        batch_size=args.batch_size,
    )

    grouped: dict[str, Any] = {"putRatings": {}, "errors": []}
    for result in results:
        if result.get("error"):
            grouped["errors"].append(result["key"])
            continue
        album = result.get("ratingAlbum")
        if album:
            grouped["putRatings"].setdefault(album, []).append(result["key"])

    output = {
        "model": model_id,
        "device": rater.device,
        "thresholds": list(thresholds),
        "total": len(results),
        "results": results,
        "grouped": grouped,
    }
    print(json.dumps(output, ensure_ascii=False))
    if grouped["errors"] and len(grouped["errors"]) == len(results):
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:  # pragma: no cover - CLI shim
    import os

    from .config import resolve_state_dir

    explicit = os.environ.get("GPHOTOS_STATE_DIR")
    return run_rate(argv if argv is not None else sys.argv[1:], state_dir=resolve_state_dir(explicit))


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
