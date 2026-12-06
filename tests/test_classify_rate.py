"""Unit tests for the LAION rater and the composable classify engine.

No network and no model downloads are required: JEV HTTP is replaced by a fake
``_call_api``, and the LAION rater is replaced by an in-memory fake for the CLI
end-to-end tests.  Torch-specific checks are skipped when torch is unavailable.
"""

from __future__ import annotations

import io
import json
import os
import sys
import threading
import types
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))


# ---------------------------------------------------------------------------
# ``gphotos_cli.config`` is owned by another module.  When it is not available
# (e.g. an early checkout), install a minimal compatible stub so these unit
# tests can run standalone.  The stub is never used when the real module exists.
# ---------------------------------------------------------------------------


def _install_config_stub() -> None:
    try:
        import gphotos_cli.config  # noqa: F401

        return
    except ImportError:
        pass

    import gphotos_cli

    stub = types.ModuleType("gphotos_cli.config")

    def resolve_state_dir(explicit: str | None = None) -> Path:
        raw = explicit or os.environ.get("GPHOTOS_STATE_DIR") or "~/.config/gphotos"
        return Path(raw).expanduser()

    def resolve_config_file(state_dir: Path) -> Path:
        return Path(state_dir).expanduser() / "config.json"

    def resolve_thumb_dir(cfg: dict, state_dir: Path) -> Path:
        raw = (cfg or {}).get("thumbDir")
        return Path(raw).expanduser() if raw else Path(state_dir).expanduser() / "thumbs"

    def resolve_model_dir() -> Path:
        raw = os.environ.get("GPHOTOS_MODEL_DIR")
        if raw:
            return Path(raw).expanduser()
        return Path.home() / ".cache" / "gphotos" / "models"

    def resolve_env_file(state_dir: Path, explicit: str | None = None) -> Path:
        raw = explicit or os.environ.get("GPHOTOS_ENV_FILE")
        return Path(raw).expanduser() if raw else Path(state_dir).expanduser() / ".env"

    def load_config(state_dir: Path) -> dict:
        path = resolve_config_file(state_dir)
        if not path.is_file():
            return {}
        return json.loads(path.read_text(encoding="utf-8"))

    def load_dotenv(env_path: Path) -> dict[str, str]:
        values: dict[str, str] = {}
        path = Path(env_path)
        if not path.is_file():
            return values
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            if line.startswith("export "):
                line = line[len("export ") :].strip()
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            values[key.strip()] = value
        return values

    def apply_proxy_env(dotenv: dict[str, str]) -> None:
        for key in (
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
            "https_proxy",
            "http_proxy",
            "no_proxy",
        ):
            if key not in os.environ and key in dotenv:
                os.environ[key] = dotenv[key]

    def get_js_runner_path() -> Path:
        return Path("runner.mjs")

    stub.resolve_state_dir = resolve_state_dir  # type: ignore[attr-defined]
    stub.resolve_config_file = resolve_config_file  # type: ignore[attr-defined]
    stub.resolve_thumb_dir = resolve_thumb_dir  # type: ignore[attr-defined]
    stub.resolve_model_dir = resolve_model_dir  # type: ignore[attr-defined]
    stub.resolve_env_file = resolve_env_file  # type: ignore[attr-defined]
    stub.load_config = load_config  # type: ignore[attr-defined]
    stub.load_dotenv = load_dotenv  # type: ignore[attr-defined]
    stub.apply_proxy_env = apply_proxy_env  # type: ignore[attr-defined]
    stub.get_js_runner_path = get_js_runner_path  # type: ignore[attr-defined]
    sys.modules["gphotos_cli.config"] = stub
    setattr(gphotos_cli, "config", stub)


_install_config_stub()

from gphotos_cli import classify as classify_mod  # noqa: E402
from gphotos_cli.classifiers import (  # noqa: E402
    ClassGroup,
    GroupAnswer,
    MultiGroupClassification,
    RatingAnswer,
    JevClassifier,
    parse_class_group,
    parse_rating_spec,
    prepare_jpeg_image,
)
from gphotos_cli.classifiers.base import RatingSpec  # noqa: E402
from gphotos_cli.rate import (  # noqa: E402
    AestheticMLP,
    DEFAULT_THRESHOLDS,
    LAION_MODEL_ID,
    WEIGHTS_FILENAME,
    default_weights_path,
    parse_thresholds,
    preprocess_clip_image,
    resolve_weights_path,
    score_to_stars,
    select_device,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def make_image(path: Path, size: tuple[int, int] = (64, 48)) -> Path:
    Image.new("RGB", size, (90, 120, 60)).save(path)
    return path


class FakeClassifier:
    """In-memory stand-in for :class:`JevClassifier`."""

    provider_name = "jev"
    model = "fake-jev"
    endpoint = "https://jev.invalid/v1/systemone"

    def __init__(self, payloads: dict[str, dict]) -> None:
        self.payloads = payloads
        self.calls: list[tuple[str, list[str], str | None]] = []

    def classify_groups(self, img_path, groups, *, rating_spec=None):
        self.calls.append(
            (
                Path(img_path).name,
                [group.name for group in groups],
                rating_spec.name if rating_spec is not None else None,
            )
        )
        payload = self.payloads.get(Path(img_path).name, {})
        answers = {}
        for group in groups:
            raw = payload.get(group.name) or {
                "choice": group.labels[0],
                "confidence": 0.9,
                "probabilities": {group.labels[0]: 0.9},
            }
            answers[group.name] = GroupAnswer(
                group=group.name,
                choice=raw["choice"],
                confidence=float(raw.get("confidence", 0.9)),
                probabilities=dict(raw.get("probabilities") or {}),
            )

        rating = None
        if rating_spec is not None:
            raw_rating = payload.get("__rating__")
            if raw_rating is not None:
                rating = RatingAnswer(
                    rating=int(raw_rating["rating"]),
                    confidence=float(raw_rating.get("confidence", 0.9)),
                    probabilities=dict(raw_rating.get("probabilities") or {}),
                    expected=raw_rating.get("expected"),
                )

        return MultiGroupClassification(
            answers=answers,
            rating=rating,
            model=self.model,
            provider=self.provider_name,
            size="64x48",
        )


class FakeLaionRater:
    """In-memory stand-in for the LAION rater adapter."""

    rater_name = "laion"
    kind = "continuous"
    device = "cpu"

    def __init__(self, scores: dict[str, tuple[float, int]]) -> None:
        self.scores = scores
        self.requested: list[str] = []

    def rate(self, items, *, rating_spec):
        self.requested = [key for key, _ in items]
        results = []
        for key, path in items:
            score, rating = self.scores[key]
            results.append(
                {
                    "key": key,
                    "path": str(path),
                    "score": score,
                    "rating": rating,
                    "ratingAlbum": rating_spec.album_for(rating),
                    "elapsedMs": 1,
                }
            )
        return results

    def describe(self):
        return {"name": "laion", "kind": "continuous"}


def run_cli(
    monkeypatch,
    capsys,
    tmp_path: Path,
    argv: list[str],
    *,
    payloads: dict[str, dict] | None = None,
    scores: dict[str, tuple[float, int]] | None = None,
):
    classifier = FakeClassifier(payloads or {})
    rater = FakeLaionRater(scores or {})
    monkeypatch.setattr(
        classify_mod, "_build_classifier", lambda *args, **kwargs: classifier
    )
    monkeypatch.setattr(classify_mod, "_build_rater", lambda *args, **kwargs: rater)
    code = classify_mod.run_classify(argv, state_dir=tmp_path)
    captured = capsys.readouterr()
    data = json.loads(captured.out) if captured.out.strip() else None
    return code, data, classifier, rater


def results_by_key(data: dict) -> dict[str, dict]:
    return {result["key"]: result for result in data["results"]}


# ---------------------------------------------------------------------------
# LAION preprocessing
# ---------------------------------------------------------------------------


def test_preprocess_clip_image_shape_dtype_and_range():
    image = Image.new("RGB", (400, 300), (128, 64, 32))
    array = preprocess_clip_image(image)

    assert array.shape == (3, 224, 224)
    assert array.dtype == np.float32
    assert np.isfinite(array).all()

    low = (0.0 - 0.48145466) / 0.26130258
    high = (1.0 - 0.40821073) / 0.26130258
    assert float(array.min()) >= low - 1e-4
    assert float(array.max()) <= high + 1e-4


def test_preprocess_clip_image_upscales_small_and_wide_images():
    for size in ((50, 100), (300, 100)):
        array = preprocess_clip_image(Image.new("RGB", size, (1, 2, 3)))
        assert array.shape == (3, 224, 224)
        assert array.dtype == np.float32


def test_preprocess_clip_image_exif_transpose_is_noop_for_plain_image():
    image = Image.new("RGB", (224, 224), (255, 255, 255))
    array = preprocess_clip_image(image)
    # White image normalized per channel.
    expected = (1.0 - np.asarray((0.48145466, 0.4578275, 0.40821073), dtype=np.float32)) / np.asarray(
        (0.26862954, 0.26130258, 0.27577711), dtype=np.float32
    )
    assert np.allclose(array[:, 0, 0], expected, atol=1e-4)


# ---------------------------------------------------------------------------
# Aesthetic MLP
# ---------------------------------------------------------------------------


def test_aesthetic_mlp_forward_shape():
    torch = pytest.importorskip("torch")

    model = AestheticMLP(768).eval()
    with torch.no_grad():
        output = model(torch.zeros(2, 768))
    assert tuple(output.shape) == (2, 1)

    linear_layers = [
        module for module in model.modules() if isinstance(module, torch.nn.Linear)
    ]
    assert len(linear_layers) == 5
    assert [layer.out_features for layer in linear_layers] == [1024, 128, 64, 16, 1]
    assert not any(
        isinstance(module, torch.nn.ReLU) for module in model.modules()
    ), "the upstream checkpoint has no ReLU activations"


# ---------------------------------------------------------------------------
# Thresholds / star mapping
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("score", "expected"),
    [
        (0.0, 1),
        (4.4999, 1),
        (4.5, 2),
        (5.1999, 2),
        (5.2, 3),
        (5.7999, 3),
        (5.8, 4),
        (6.3999, 4),
        (6.4, 5),
        (10.0, 5),
    ],
)
def test_score_to_stars_boundaries(score, expected):
    assert score_to_stars(score, DEFAULT_THRESHOLDS) == expected


def test_parse_thresholds_accepts_string_list_and_tuple():
    expected = (4.5, 5.2, 5.8, 6.4)
    assert parse_thresholds("4.5,5.2,5.8,6.4") == expected
    assert parse_thresholds("4.5, 5.2, 5.8, 6.4") == expected
    assert parse_thresholds([4.5, 5.2, 5.8, 6.4]) == expected
    assert parse_thresholds((4.5, 5.2, 5.8, 6.4)) == expected
    assert parse_thresholds("4.5 5.2 5.8 6.4") == expected


@pytest.mark.parametrize(
    "spec",
    [
        "4.5,5.2,5.8",
        "4.5,5.2,5.8,6.4,7.0",
        "4.5,5.2,5.2,6.4",
        "6.4,5.8,5.2,4.5",
        "a,b,c,d",
    ],
)
def test_parse_thresholds_rejects_invalid_specs(spec):
    with pytest.raises(ValueError):
        parse_thresholds(spec)


def test_default_weights_path_honours_model_dir(monkeypatch, tmp_path):
    monkeypatch.setenv("GPHOTOS_MODEL_DIR", str(tmp_path / "models"))
    expected = tmp_path / "models" / LAION_MODEL_ID / WEIGHTS_FILENAME
    assert default_weights_path() == expected


def test_resolve_weights_path_explicit_missing_file(tmp_path):
    with pytest.raises(FileNotFoundError):
        resolve_weights_path(tmp_path / "missing.pth")


def test_select_device_cpu_and_invalid():
    assert select_device("cpu") == "cpu"
    with pytest.raises(ValueError):
        select_device("cuda")


# ---------------------------------------------------------------------------
# Class group parsing
# ---------------------------------------------------------------------------


def test_parse_theme_preset():
    group = parse_class_group("theme")
    assert group.name == "theme"
    assert len(group.criteria) == 14
    assert set(group.criteria) >= {"lab", "portrait", "cover", "document", "landscape"}
    assert group.albums["portrait"] == "📌肖像"
    assert group.albums["lab"] == "📌 实验室"
    assert group.skip_rating_labels == ("document", "cover")
    assert group.keep_timeline_labels == ("portrait", "landscape")
    assert group.always_keep_timeline_labels == ("cover",)
    assert group.document_labels == ("document",)
    assert group.document_group is False
    assert "cover" in group.instructions


def test_parse_document_type_preset():
    group = parse_class_group("document_type")
    assert group.name == "document_type"
    assert group.document_group is True
    assert len(group.labels) == 9
    assert group.labels[0] == "none"
    assert "Receipts" in group.criteria
    assert group.albums == {}


def test_parse_legacy_preset_and_basic_alias():
    legacy = parse_class_group("legacy")
    assert legacy.name == "legacy"
    assert set(legacy.labels) == {"lab", "selfie", "food", "other"}
    basic = parse_class_group("basic")
    assert basic.name == "legacy"
    assert basic.labels == legacy.labels


def test_parse_theme_preset_honours_config_overrides():
    cfg = {
        "themeAlbums": {"portrait": "PORTRAITS"},
        "keepTimelineThemes": ["portrait"],
        "alwaysKeepTimelineThemes": ["cover", "landscape"],
    }
    group = parse_class_group("theme", cfg)
    assert group.albums["portrait"] == "PORTRAITS"
    assert group.keep_timeline_labels == ("portrait",)
    assert group.always_keep_timeline_labels == ("cover", "landscape")


def test_parse_class_group_from_config():
    cfg = {
        "classGroups": {
            "mood": {
                "name": "mood",
                "instructions": "Pick a mood.",
                "criteria": {"happy": "Smiling people.", "calm": "Quiet scene."},
                "albums": {"happy": "😀"},
                "threshold": 0.7,
                "skipRatingLabels": ["calm"],
                "keepTimelineLabels": ["happy"],
                "alwaysKeepTimelineLabels": ["calm"],
                "documentLabels": ["calm"],
            }
        }
    }
    group = parse_class_group("mood", cfg)
    assert group.name == "mood"
    assert group.instructions == "Pick a mood."
    assert group.labels == ("happy", "calm")
    assert group.albums == {"happy": "😀"}
    assert group.threshold == 0.7
    assert group.skip_rating_labels == ("calm",)
    assert group.document_labels == ("calm",)


def test_parse_class_group_from_config_labels_only():
    cfg = {"classGroups": {"color": {"labels": ["red", "green"]}}}
    group = parse_class_group("color", cfg)
    assert group.labels == ("red", "green")
    assert "red" in group.instructions


def test_parse_class_group_from_config_labels_mapping():
    cfg = {
        "classGroups": {
            "color": {"labels": {"red": "Warm red tones.", "green": "Foliage."}}
        }
    }
    group = parse_class_group("color", cfg)
    assert group.labels == ("red", "green")
    assert group.criteria["green"] == "Foliage."


def test_parse_inline_class_group_comma_syntax():
    group = parse_class_group("mood=happy,sad")
    assert group.name == "mood"
    assert group.labels == ("happy", "sad")
    assert group.albums == {}
    assert "happy" in group.instructions


def test_parse_inline_class_group_description_syntax():
    group = parse_class_group("mood=happy:smiling faces|sad:crying faces")
    assert group.labels == ("happy", "sad")
    assert group.criteria["happy"] == "smiling faces"
    assert group.criteria["sad"] == "crying faces"


def test_parse_inline_bare_labels_are_auto_named_by_index():
    first = parse_class_group("happy,calm")
    assert first.name == "group_1"
    assert first.labels == ("happy", "calm")
    third = parse_class_group("a,b,c", index=2)
    assert third.name == "group_3"
    assert third.labels == ("a", "b", "c")


def test_parse_class_group_unknown_raises_helpful_error():
    with pytest.raises(ValueError) as excinfo:
        parse_class_group("also-unknown")
    message = str(excinfo.value)
    assert "theme" in message
    assert "name=label1" in message


def test_parse_class_group_rejects_reserved_rating_name():
    with pytest.raises(ValueError):
        ClassGroup(name="__rating__", instructions="x", criteria={"a": "b"})


# ---------------------------------------------------------------------------
# Rating spec parsing
# ---------------------------------------------------------------------------


def test_parse_rating_stars_defaults():
    spec = parse_rating_spec("stars")
    assert spec.name == "stars"
    assert spec.labels == ("1", "2", "3", "4", "5")
    assert spec.thresholds == DEFAULT_THRESHOLDS
    assert spec.albums[4] == "⭐️⭐️⭐️⭐️"
    assert spec.min_keep_rating >= 1


def test_parse_rating_aliases():
    for alias in ("1-5", "aesthetic"):
        spec = parse_rating_spec(alias)
        assert spec.labels == ("1", "2", "3", "4", "5")


def test_parse_rating_inline_thresholds():
    spec = parse_rating_spec("stars:3.0,4.0,5.0,6.0")
    assert spec.thresholds == (3.0, 4.0, 5.0, 6.0)
    assert spec.name == "stars"


def test_parse_rating_bare_thresholds():
    spec = parse_rating_spec("4.1,4.9,5.5,6.1")
    assert spec.thresholds == (4.1, 4.9, 5.5, 6.1)
    assert spec.labels == ("1", "2", "3", "4", "5")


def test_parse_rating_from_config():
    cfg = {
        "ratingGroups": {
            "quality": {
                "name": "quality",
                "labels": ["low", "mid", "high"],
                "albums": {"low": "L", "mid": "M", "high": "H"},
                "thresholds": [1.0, 2.0, 3.0, 4.0],
                "minKeepRating": 2,
            }
        }
    }
    spec = parse_rating_spec("quality", cfg)
    assert spec.name == "quality"
    assert spec.labels == ("low", "mid", "high")
    assert spec.albums == {1: "L", 2: "M", 3: "H"}
    assert spec.thresholds == (1.0, 2.0, 3.0, 4.0)
    assert spec.min_keep_rating == 2


def test_parse_rating_honours_config_albums_and_thresholds():
    cfg = {
        "ratingAlbums": {"1": "ONE", "4": "FOUR"},
        "laionThresholds": [1.1, 2.2, 3.3, 4.4],
        "keepTimelineMinRating": 4,
    }
    spec = parse_rating_spec("stars", cfg)
    assert spec.albums[1] == "ONE"
    assert spec.albums[4] == "FOUR"
    assert spec.thresholds == (1.1, 2.2, 3.3, 4.4)
    assert spec.min_keep_rating == 4


def test_parse_rating_config_group_uses_global_rating_albums():
    cfg = {
        "ratingGroups": {
            "quality": {"labels": ["low", "mid", "high"], "thresholds": [1, 2, 3, 4]}
        },
        "ratingAlbums": {"2": "MID-ALBUM"},
    }
    spec = parse_rating_spec("quality", cfg)
    assert spec.albums[2] == "MID-ALBUM"
    assert spec.albums[1] == "⭐️"


def test_parse_rating_inline_album_spec():
    spec = parse_rating_spec("stars=1:bad,2:meh,3:ok,4:good,5:great")
    assert spec.name == "stars"
    assert spec.labels == ("1", "2", "3", "4", "5")
    assert spec.albums[4] == "good"


def test_parse_rating_unknown_raises_helpful_error():
    with pytest.raises(ValueError) as excinfo:
        parse_rating_spec("not-a-rating")
    assert "stars" in str(excinfo.value)


# ---------------------------------------------------------------------------
# JEV image preparation and mocked HTTP call
# ---------------------------------------------------------------------------


def test_prepare_jpeg_image_returns_bounded_jpeg(tmp_path):
    source = make_image(tmp_path / "wide.jpg", (400, 200))
    payload, width, height = prepare_jpeg_image(source)
    assert payload.startswith(b"\xff\xd8")
    assert 280 <= width <= 1568
    assert 280 <= height <= 1568
    with Image.open(io.BytesIO(payload)) as decoded:
        assert decoded.size == (width, height)


def test_jev_classify_groups_sends_single_request_and_normalizes(tmp_path):
    image = make_image(tmp_path / "photo.jpg")
    classifier = JevClassifier(
        endpoint="https://jev.invalid/v1/systemone",
        api_key="test-key",
        model="jev-test",
        timeout=5,
    )
    captured: dict = {}

    def fake_call(jpeg_bytes, questions):
        captured["jpeg"] = jpeg_bytes
        captured["questions"] = questions
        return {
            "model": "jev-test",
            "answers": {
                "theme": {
                    "choice": "portrait",
                    "confidence": 0.93,
                    "probabilities": {"portrait": 0.93, "landscape": 0.05},
                },
                "document_type": {
                    "choice": "none",
                    "confidence": 0.88,
                    "probabilities": {"none": 0.88, "Receipts": 0.02},
                },
                "__rating__": {
                    "choice": "4",
                    "confidence": 0.8,
                    "probabilities": {"3": 0.1, "4": 0.8, "5": 0.1},
                },
            },
        }

    classifier._call_api = fake_call  # type: ignore[method-assign]

    groups = [parse_class_group("theme"), parse_class_group("document_type")]
    rating_spec = parse_rating_spec("stars")
    result = classifier.classify_groups(image, groups, rating_spec=rating_spec)

    assert set(captured["questions"]) == {"theme", "document_type", "__rating__"}
    assert captured["questions"]["theme"]["type"] == "choice"
    assert set(captured["questions"]["theme"]["criteria"]) == set(
        groups[0].labels
    )
    assert captured["jpeg"].startswith(b"\xff\xd8")

    assert result.answers["theme"].choice == "portrait"
    assert result.answers["theme"].confidence == pytest.approx(0.93)
    assert result.answers["document_type"].choice == "none"
    assert result.rating is not None
    assert result.rating.rating == 4
    assert result.rating.expected == pytest.approx(4.0)
    assert result.provider == "jev"
    assert result.model == "jev-test"


def test_jev_client_posts_single_request_to_local_http_server(tmp_path):
    image = make_image(tmp_path / "served.jpg", (500, 400))
    captured: dict = {}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - stdlib naming
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            captured["auth"] = self.headers.get("Authorization")
            captured["danger"] = self.headers.get("TypeSafe-Danger-Zone-Images")
            captured["questions"] = body["questions"]
            captured["model"] = body["model"]
            asset = next(iter(body["assets"].values()))
            captured["asset_ok"] = (
                asset.get("format") == "jpg"
                and str(asset.get("data_base64", "")).startswith("/9j/")
            )
            payload = json.dumps(
                {
                    "model": body["model"],
                    "answers": {
                        "theme": {
                            "choice": "portrait",
                            "confidence": 0.9,
                            "probabilities": {"portrait": 0.9, "landscape": 0.05},
                        },
                        "__rating__": {
                            "choice": "4",
                            "confidence": 0.8,
                            "probabilities": {"3": 0.1, "4": 0.8, "5": 0.1},
                        },
                    },
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):  # silence the test server
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        classifier = JevClassifier(
            endpoint=f"http://127.0.0.1:{server.server_port}/v1/systemone",
            api_key="test-key",
            model="jev-test",
            timeout=5,
        )
        result = classifier.classify_groups(
            image,
            [parse_class_group("theme")],
            rating_spec=parse_rating_spec("stars"),
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)

    assert captured["auth"] == "Bearer test-key"
    assert captured["danger"] == "true"
    assert captured["model"] == "jev-test"
    assert captured["asset_ok"] is True
    assert set(captured["questions"]) == {"theme", "__rating__"}
    assert captured["questions"]["__rating__"]["criteria"]["4"]
    assert result.answers["theme"].choice == "portrait"
    assert result.rating.rating == 4
    assert result.size == "500x400"


def test_jev_classify_groups_falls_back_to_highest_probability(tmp_path):
    image = make_image(tmp_path / "photo.jpg")
    classifier = JevClassifier(
        endpoint="https://jev.invalid/v1/systemone",
        api_key="test-key",
        model="jev-test",
    )

    def fake_call(jpeg_bytes, questions):
        return {
            "answers": {
                "theme": {
                    "choice": "not-a-label",
                    "confidence": 0.5,
                    "probabilities": {"portrait": 0.2, "landscape": 0.6},
                }
            }
        }

    classifier._call_api = fake_call  # type: ignore[method-assign]
    result = classifier.classify_groups(image, [parse_class_group("theme")])
    assert result.answers["theme"].choice == "landscape"


# ---------------------------------------------------------------------------
# End-to-end classify CLI
# ---------------------------------------------------------------------------


def _theme_payload(choice: str, confidence: float, **extra) -> dict:
    payload = {
        "theme": {
            "choice": choice,
            "confidence": confidence,
            "probabilities": {choice: confidence},
        }
    }
    payload.update(extra)
    return payload


def test_classify_rating_failure_routes_to_confirm(monkeypatch, capsys, tmp_path):
    make_image(tmp_path / "p.jpg")
    classifier = FakeClassifier({"p.jpg": _theme_payload("portrait", 0.9)})
    monkeypatch.setattr(classify_mod, "_build_classifier", lambda *a, **k: classifier)

    class BrokenRater:
        device = "cpu"

        def rate(self, items, *, rating_spec):
            return [{"key": key, "error": "model exploded"} for key, _ in items]

    monkeypatch.setattr(classify_mod, "_build_rater", lambda *a, **k: BrokenRater())

    code = classify_mod.run_classify(
        [
            "--classes",
            "theme",
            "--rate",
            "stars",
            "--classifier",
            "jev",
            "--rater",
            "laion",
            str(tmp_path / "p.jpg"),
        ],
        state_dir=tmp_path,
    )
    data = json.loads(capsys.readouterr().out)
    assert code == 0
    result = data["results"][0]
    assert result["action"] == "confirm"
    assert result["confirmReason"] == "rating_error"
    assert result["shouldArchive"] is False
    assert result["ratingError"] == "model exploded"
    assert data["grouped"]["confirm"] == ["p"]


def test_classify_composable_groups_laion_rating(monkeypatch, capsys, tmp_path):
    names = ["portrait4.jpg", "portrait2.jpg", "cover.jpg", "document.jpg", "lowconf.jpg"]
    for name in names:
        make_image(tmp_path / name)

    payloads = {
        "portrait4.jpg": _theme_payload(
            "portrait", 0.93, document_type={"choice": "none", "confidence": 0.9}
        ),
        "portrait2.jpg": _theme_payload(
            "portrait", 0.9, document_type={"choice": "none", "confidence": 0.9}
        ),
        "cover.jpg": _theme_payload(
            "cover", 0.95, document_type={"choice": "none", "confidence": 0.9}
        ),
        "document.jpg": _theme_payload(
            "document",
            0.95,
            document_type={
                "choice": "Receipts",
                "confidence": 0.91,
                "probabilities": {"Receipts": 0.91, "none": 0.02},
            },
        ),
        "lowconf.jpg": _theme_payload(
            "landscape",
            0.41,
            document_type={"choice": "none", "confidence": 0.9},
        ),
    }
    scores = {
        "portrait4": (8.4, 4),
        "portrait2": (5.4, 2),
        "cover": (9.9, 5),
        "document": (9.9, 5),
        "lowconf": (7.0, 4),
    }

    argv = [
        "--classes",
        "theme",
        "--classes",
        "document_type",
        "--rate",
        "stars",
        "--classifier",
        "jev",
        "--rater",
        "laion",
        *[str(tmp_path / name) for name in names],
    ]
    code, data, classifier, rater = run_cli(
        monkeypatch, capsys, tmp_path, argv, payloads=payloads, scores=scores
    )

    assert code == 0
    assert data["total"] == 5
    assert [entry[1] for entry in classifier.calls][0] == ["theme", "document_type"]
    assert all(entry[2] is None for entry in classifier.calls)
    # Covers and documents skip the LAION rating; the rest are rated.
    assert sorted(rater.requested) == ["lowconf", "portrait2", "portrait4"]

    by_key = results_by_key(data)

    portrait4 = by_key["portrait4"]
    assert portrait4["theme"] == "portrait"
    assert portrait4["rating"] == 4
    assert portrait4["ratingAlbum"] == "⭐️⭐️⭐️⭐️"
    assert portrait4["ratingSource"] == "laion"
    assert portrait4["keepOnTimeline"] is True
    assert portrait4["shouldArchive"] is False
    assert portrait4["albums"] == ["📌肖像", "⭐️⭐️⭐️⭐️"]
    assert portrait4["action"] == "put"

    portrait2 = by_key["portrait2"]
    assert portrait2["rating"] == 2
    assert portrait2["keepOnTimeline"] is False
    assert portrait2["shouldArchive"] is True
    assert portrait2["albums"] == ["📌肖像", "⭐️⭐️"]

    cover = by_key["cover"]
    assert cover["rating"] is None
    assert cover["ratingAlbum"] is None
    assert cover["keepOnTimeline"] is True
    assert cover["shouldArchive"] is False
    assert cover["albums"] == ["📌封面"]
    assert cover["action"] == "put"

    document = by_key["document"]
    assert document["rating"] is None
    assert document["action"] == "document"
    assert document["documentType"] == "Receipts"
    assert document["shouldArchive"] is True
    assert document["keepOnTimeline"] is False
    assert document["albums"] == []

    low = by_key["lowconf"]
    assert low["action"] == "confirm"
    assert low["confirmReason"] == "low_confidence"
    assert low["shouldArchive"] is False

    grouped = data["grouped"]
    assert sorted(grouped["putByAlbum"]["📌肖像"]) == ["portrait2", "portrait4"]
    assert grouped["putRatings"]["⭐️⭐️⭐️⭐️"] == ["portrait4"]
    assert grouped["documents"]["Receipts"] == ["document"]
    assert "portrait2" in grouped["archive"]
    assert "portrait4" in grouped["keepOnTimeline"]
    assert "cover" in grouped["keepOnTimeline"]
    assert grouped["confirm"] == ["lowconf"]


def test_classify_custom_composable_groups(monkeypatch, capsys, tmp_path):
    make_image(tmp_path / "a.jpg")
    payloads = {
        "a.jpg": {
            "mood": {"choice": "happy", "confidence": 0.9, "probabilities": {"happy": 0.9}},
            "scene": {
                "choice": "indoor",
                "confidence": 0.8,
                "probabilities": {"indoor": 0.8},
            },
        }
    }
    argv = [
        "--classes",
        "mood=happy,calm",
        "--classes",
        "scene=indoor,outdoor",
        "--classifier",
        "jev",
        str(tmp_path / "a.jpg"),
    ]
    code, data, classifier, _ = run_cli(
        monkeypatch, capsys, tmp_path, argv, payloads=payloads
    )

    assert code == 0
    assert classifier.calls[0][1] == ["mood", "scene"]
    result = data["results"][0]
    assert result["classes"]["mood"]["label"] == "happy"
    assert result["classes"]["scene"]["label"] == "indoor"
    assert result["albums"] == []
    assert result["action"] == "put"
    assert result["keepOnTimeline"] is False
    assert result["shouldArchive"] is False
    assert result["rating"] is None
    assert data["classes"][0]["name"] == "mood"
    assert data["classes"][1]["name"] == "scene"


def test_classify_jev_rater_uses_single_classifier_call(monkeypatch, capsys, tmp_path):
    make_image(tmp_path / "p.jpg")
    payloads = {
        "p.jpg": _theme_payload(
            "portrait",
            0.92,
            __rating__={
                "rating": 4,
                "confidence": 0.85,
                "probabilities": {"4": 0.85, "5": 0.1},
                "expected": 4.1,
            },
        )
    }
    argv = [
        "--classes",
        "theme",
        "--rate",
        "stars",
        "--classifier",
        "jev",
        "--rater",
        "jev",
        str(tmp_path / "p.jpg"),
    ]
    code, data, classifier, _ = run_cli(
        monkeypatch, capsys, tmp_path, argv, payloads=payloads
    )

    assert code == 0
    assert len(classifier.calls) == 1
    assert classifier.calls[0][2] == "stars"
    result = data["results"][0]
    assert result["rating"] == 4
    assert result["ratingAlbum"] == "⭐️⭐️⭐️⭐️"
    assert result["ratingSource"] == "jev"
    assert result["keepOnTimeline"] is True
    assert result["albums"] == ["📌肖像", "⭐️⭐️⭐️⭐️"]
    assert data["rater"]["name"] == "jev"


def test_classify_rater_jev_custom_model_selects_classifier_model(
    monkeypatch, capsys, tmp_path
):
    make_image(tmp_path / "p.jpg")
    payloads = {
        "p.jpg": _theme_payload(
            "portrait",
            0.9,
            __rating__={"rating": 3, "confidence": 0.8, "probabilities": {"3": 0.8}},
        )
    }
    classifier = FakeClassifier(payloads)
    seen_specs: list[str] = []

    def builder(spec, **kwargs):
        seen_specs.append(spec)
        return classifier

    monkeypatch.setattr(classify_mod, "_build_classifier", builder)
    monkeypatch.setattr(classify_mod, "_build_rater", lambda *a, **k: FakeLaionRater({}))

    code = classify_mod.run_classify(
        [
            "--classes",
            "theme",
            "--rate",
            "stars",
            "--rater",
            "jev:custom-model",
            str(tmp_path / "p.jpg"),
        ],
        state_dir=tmp_path,
    )
    data = json.loads(capsys.readouterr().out)
    assert code == 0
    assert seen_specs == ["jev:custom-model"]
    assert data["results"][0]["rating"] == 3


def test_classify_rating_only_without_classifier(monkeypatch, capsys, tmp_path):
    make_image(tmp_path / "solo.jpg")

    def exploding_builder(*args, **kwargs):  # pragma: no cover - must not be used
        raise AssertionError("classifier must not be built for rating-only runs")

    monkeypatch.setattr(classify_mod, "_build_classifier", exploding_builder)
    rater = FakeLaionRater({"solo": (7.2, 4)})
    monkeypatch.setattr(classify_mod, "_build_rater", lambda *a, **k: rater)

    code = classify_mod.run_classify(
        ["--rate", "stars", "--rater", "laion", str(tmp_path / "solo.jpg")],
        state_dir=tmp_path,
    )
    data = json.loads(capsys.readouterr().out)

    assert code == 0
    result = data["results"][0]
    assert result["action"] == "rate"
    assert result["rating"] == 4
    assert result["albums"] == ["⭐️⭐️⭐️⭐️"]
    assert result["shouldArchive"] is False
    assert rater.requested == ["solo"]
    assert data["classes"] == []


def test_classify_confirms_food_ambiguity(monkeypatch, capsys, tmp_path):
    make_image(tmp_path / "meal.jpg")
    payloads = {
        "meal.jpg": {
            "theme": {
                "choice": "food_home",
                "confidence": 0.44,
                "probabilities": {"food_home": 0.44, "food_restaurant": 0.39},
            }
        }
    }
    argv = [
        "--classes",
        "theme",
        "--classifier",
        "jev",
        str(tmp_path / "meal.jpg"),
    ]
    code, data, _, _ = run_cli(monkeypatch, capsys, tmp_path, argv, payloads=payloads)
    assert code == 0
    result = data["results"][0]
    assert result["action"] == "confirm"
    assert result["confirmReason"] == "food_home_vs_restaurant"


def test_classify_rejects_mode_flag(tmp_path):
    with pytest.raises(SystemExit) as excinfo:
        classify_mod.run_classify(
            ["--mode", "3d", str(tmp_path / "x.jpg")], state_dir=tmp_path
        )
    assert excinfo.value.code == 2


def test_classify_list_presets_includes_config_groups(monkeypatch, capsys, tmp_path):
    config = {
        "classGroups": {
            "mood": {"criteria": {"happy": "smiling", "calm": "quiet"}}
        },
        "ratingGroups": {
            "quality": {"labels": ["low", "high"], "thresholds": [1, 2, 3, 4]}
        },
    }
    (tmp_path / "config.json").write_text(json.dumps(config), encoding="utf-8")

    code = classify_mod.run_classify(["--list-presets"], state_dir=tmp_path)
    data = json.loads(capsys.readouterr().out)

    assert code == 0
    assert {"theme", "document_type", "legacy", "mood"} <= set(data["classGroups"])
    assert data["classGroups"]["mood"]["labels"] == ["happy", "calm"]
    assert "stars" in data["ratingGroups"]
    assert "quality" in data["ratingGroups"]


def test_classify_list_models(monkeypatch, capsys, tmp_path):
    code = classify_mod.run_classify(["--list-models"], state_dir=tmp_path)
    data = json.loads(capsys.readouterr().out)
    assert code == 0
    assert data["defaultClassifier"] == "jev"
    assert data["defaultRater"] == "laion"
    assert {entry["name"] for entry in data["raters"]} == {"laion", "jev", "none"}
    assert any(item.get("provider") == "jev" for item in data["classifiers"])


def test_classify_missing_image_is_reported_as_error(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(
        classify_mod, "_build_classifier", lambda *a, **k: FakeClassifier({})
    )
    code = classify_mod.run_classify(
        ["--classes", "theme", "--classifier", "jev", str(tmp_path / "absent.jpg")],
        state_dir=tmp_path,
    )
    data = json.loads(capsys.readouterr().out)
    assert code == 1
    assert data["results"][0]["action"] == "error"
    assert "not found" in data["results"][0]["error"]
    assert data["grouped"]["errors"] == ["absent"]


# ---------------------------------------------------------------------------
# Privacy guard: no personal absolute paths in shipped modules
# ---------------------------------------------------------------------------


def test_no_personal_paths_in_module_sources():
    modules = [
        SRC / "gphotos_cli" / "rate.py",
        SRC / "gphotos_cli" / "classify.py",
        SRC / "gphotos_cli" / "classifiers" / "__init__.py",
        SRC / "gphotos_cli" / "classifiers" / "base.py",
        SRC / "gphotos_cli" / "classifiers" / "presets.py",
        SRC / "gphotos_cli" / "classifiers" / "jev.py",
    ]
    home = str(Path.home())
    for path in modules:
        text = path.read_text(encoding="utf-8")
        assert home not in text, f"home directory path leaked into {path.name}"
