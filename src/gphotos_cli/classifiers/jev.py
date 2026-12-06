"""TypeSafe JEV (``/v1/systemone`` Images API) classifier backend.

All group questions for one image are sent in a single HTTP request.  Image
preparation uses Pillow only (EXIF-orient, resize, pad, JPEG encode) so it works
on every platform and avoids spawning ``sips`` per image.
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from .base import (
    BaseClassifier,
    ClassGroup,
    GroupAnswer,
    MultiGroupClassification,
    RatingAnswer,
    RatingSpec,
)

MIN_DIM = 280
MAX_DIM = 1568
TARGET_MAX_DIM = 1280
JPEG_QUALITY = 85

_LANCZOS = getattr(Image, "Resampling", Image).LANCZOS
_WHITE = (255, 255, 255)


def normalize_systemone_url(base_url: str) -> str:
    url = (base_url or "").strip().rstrip("/")
    if not url:
        return ""
    if url.endswith("/systemone"):
        return url
    if url.endswith("/v1"):
        return url + "/systemone"
    return url + "/v1/systemone"


def prepare_jpeg_image(
    src: Path,
    tmp_dir: Path | None = None,
    *,
    min_dim: int = MIN_DIM,
    max_dim: int = MAX_DIM,
    target_max_dim: int = TARGET_MAX_DIM,
    quality: int = JPEG_QUALITY,
) -> tuple[bytes, int, int]:
    """Return ``(jpeg_bytes, width, height)`` within the requested bounds.

    The image is EXIF-oriented, converted to RGB, scaled down to
    ``target_max_dim`` when needed, scaled up to at least ``min_dim`` when that
    still fits in ``max_dim``, otherwise padded (white) up to ``min_dim``.
    ``tmp_dir`` is accepted for API compatibility but no temporary file is used.
    """
    with Image.open(src) as opened:
        opened.load()
        image = ImageOps.exif_transpose(opened).convert("RGB")

    width, height = image.size
    if width <= 0 or height <= 0:
        raise ValueError(f"image has zero width or height: {src}")

    new_width, new_height = width, height

    if max(new_width, new_height) > target_max_dim:
        scale = target_max_dim / float(max(new_width, new_height))
        new_width = max(1, int(round(new_width * scale)))
        new_height = max(1, int(round(new_height * scale)))

    need_pad = False
    if min_dim > 0 and min(new_width, new_height) < min_dim:
        scale = min_dim / float(min(new_width, new_height))
        scaled_max = int(round(max(new_width, new_height) * scale))
        if scaled_max <= max_dim:
            new_width = max(min_dim, int(round(new_width * scale)))
            new_height = max(min_dim, int(round(new_height * scale)))
        else:
            need_pad = True

    if (new_width, new_height) != (width, height):
        image = image.resize((new_width, new_height), _LANCZOS)

    if need_pad:
        pad_width = max(new_width, min_dim)
        pad_height = max(new_height, min_dim)
        canvas = Image.new("RGB", (pad_width, pad_height), _WHITE)
        canvas.paste(image, ((pad_width - new_width) // 2, (pad_height - new_height) // 2))
        image = canvas

    out_width, out_height = image.size
    if min_dim > 0 and (out_width < min_dim or out_height < min_dim):
        raise RuntimeError(
            f"prepared image {out_width}x{out_height} is smaller than min_dim={min_dim}"
        )
    if out_width > max_dim or out_height > max_dim:
        raise RuntimeError(
            f"prepared image {out_width}x{out_height} exceeds max_dim={max_dim}"
        )

    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=quality, optimize=True)
    return buffer.getvalue(), out_width, out_height


def _as_confidence(answer: dict[str, Any]) -> float:
    try:
        value = float(answer.get("confidence", 0.0))
    except (TypeError, ValueError):
        return 0.0
    return max(0.0, min(1.0, value))


def _probabilities(answer: dict[str, Any], labels: tuple[str, ...]) -> dict[str, float]:
    raw = answer.get("probabilities") or {}
    if not isinstance(raw, dict):
        return {}
    probabilities: dict[str, float] = {}
    for label in labels:
        if label in raw:
            try:
                probabilities[label] = round(float(raw[label]), 4)
            except (TypeError, ValueError):
                continue
    if not probabilities:
        for key, value in raw.items():
            try:
                probabilities[str(key)] = round(float(value), 4)
            except (TypeError, ValueError):
                continue
    return probabilities


def _resolve_choice(answer: dict[str, Any], labels: tuple[str, ...], *, kind: str) -> str:
    raw = answer.get("choice")
    if isinstance(raw, str):
        text = raw.strip()
        if text in labels:
            return text
        lowered = {label.lower(): label for label in labels}
        if text.lower() in lowered:
            return lowered[text.lower()]
        numeric = re.match(r"^\s*(\d+)", text)
        if numeric and numeric.group(1) in labels:
            return numeric.group(1)
        if kind == "rating":
            try:
                value = int(round(float(text)))
            except (TypeError, ValueError):
                value = 0
            if 1 <= value <= len(labels):
                return labels[value - 1]

    probabilities = _probabilities(answer, labels)
    if probabilities:
        best = max(probabilities, key=lambda label: probabilities[label])
        if probabilities[best] > 0:
            return best

    raise RuntimeError(f"unexpected JEV {kind} choice {raw!r} (expected one of {labels})")


class JevClassifier(BaseClassifier):
    """Classifier backed by the TypeSafe JEV ``/v1/systemone`` choice API."""

    provider_name = "jev"
    default_model = "jev-latest"
    description = "TypeSafe JEV Images API (/v1/systemone multi-question choice classification)"
    model_prefixes = ("jev-", "jev_")

    def __init__(
        self,
        *,
        endpoint: str,
        api_key: str,
        model: str,
        timeout: int = 30,
    ) -> None:
        super().__init__(model=model, endpoint=endpoint, timeout=timeout)
        self.api_key = api_key

    @classmethod
    def from_env(
        cls,
        *,
        model: str | None,
        timeout: int,
        dotenv: dict[str, str],
        env_path: Path,
    ) -> "JevClassifier":
        dotenv = dotenv or {}
        raw_url = os.environ.get("JEV_BASE_URL") or dotenv.get("JEV_BASE_URL", "")
        api_key = os.environ.get("JEV_API_KEY") or dotenv.get("JEV_API_KEY", "")
        resolved_model = (
            (model or "").strip()
            or os.environ.get("JEV_MODEL")
            or dotenv.get("JEV_MODEL", cls.default_model)
        )
        endpoint = normalize_systemone_url(raw_url)
        if not endpoint or not api_key:
            raise ValueError(
                "missing JEV_BASE_URL or JEV_API_KEY "
                f"(checked process env and {env_path})"
            )
        return cls(
            endpoint=endpoint,
            api_key=api_key,
            model=resolved_model,
            timeout=timeout,
        )

    @classmethod
    def describe(cls, dotenv: dict[str, str]) -> dict[str, Any]:
        dotenv = dotenv or {}
        raw_url = os.environ.get("JEV_BASE_URL") or dotenv.get("JEV_BASE_URL", "")
        api_key = os.environ.get("JEV_API_KEY") or dotenv.get("JEV_API_KEY", "")
        env_model = os.environ.get("JEV_MODEL") or dotenv.get("JEV_MODEL", cls.default_model)
        return {
            "provider": cls.provider_name,
            "defaultModel": env_model,
            "configured": bool(raw_url and api_key),
            "endpoint": normalize_systemone_url(raw_url) or None,
            "envVars": ["JEV_BASE_URL", "JEV_API_KEY", "JEV_MODEL"],
            "description": cls.description,
        }

    def _call_api(self, jpeg_bytes: bytes, questions: dict[str, Any]) -> dict[str, Any]:
        ref = str(uuid.uuid4())
        payload = {
            "model": self.model,
            "state": {"photo": ref},
            "assets": {
                ref: {
                    "type": "image",
                    "format": "jpg",
                    "data_base64": base64.b64encode(jpeg_bytes).decode("ascii"),
                }
            },
            "questions": questions,
        }
        data = json.dumps(payload).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
            "TypeSafe-Danger-Zone-Images": "true",
        }

        last_err: Exception | None = None
        for attempt in range(2):
            request = urllib.request.Request(
                self.endpoint, data=data, headers=headers, method="POST"
            )
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    return json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                body = exc.read().decode("utf-8", errors="replace")
                if exc.code == 400 and "TypeSafe-Danger-Zone-Images" in body:
                    raise RuntimeError(
                        f"HTTP 400 from {self.endpoint}: upstream did not receive "
                        "'TypeSafe-Danger-Zone-Images: true' (a proxy may strip this "
                        f"experimental header). Raw: {body}"
                    ) from exc
                if exc.code >= 500 and attempt == 0:
                    last_err = RuntimeError(f"HTTP {exc.code}: {body[:300]}")
                    time.sleep(1.0)
                    continue
                raise RuntimeError(f"HTTP {exc.code}: {body[:400]}") from exc
            except Exception as exc:  # noqa: BLE001 - retry transport errors once
                last_err = exc
                if attempt == 0:
                    time.sleep(1.0)
                    continue
                raise
        raise RuntimeError(str(last_err))

    def classify_groups(
        self,
        img_path: Path,
        groups: list[ClassGroup],
        *,
        rating_spec: RatingSpec | None = None,
    ) -> MultiGroupClassification:
        questions: dict[str, Any] = {}
        for group in groups:
            questions[group.name] = {
                "type": "choice",
                "instructions": group.instructions,
                "criteria": dict(group.criteria),
            }
        if rating_spec is not None:
            questions["__rating__"] = {
                "type": "choice",
                "instructions": rating_spec.instructions,
                "criteria": dict(rating_spec.criteria) or {
                    label: f"Rating {label}" for label in rating_spec.labels
                },
            }

        jpeg_bytes, out_width, out_height = prepare_jpeg_image(img_path)
        response = self._call_api(jpeg_bytes, questions)
        raw_answers = response.get("answers") or {}
        if not isinstance(raw_answers, dict):
            raw_answers = {}

        answers: dict[str, GroupAnswer] = {}
        for group in groups:
            raw = raw_answers.get(group.name)
            if not isinstance(raw, dict):
                raise RuntimeError(f"JEV response is missing an answer for {group.name!r}")
            choice = _resolve_choice(raw, group.labels, kind="group")
            answers[group.name] = GroupAnswer(
                group=group.name,
                choice=choice,
                confidence=_as_confidence(raw),
                probabilities=_probabilities(raw, group.labels),
            )

        rating_answer: RatingAnswer | None = None
        if rating_spec is not None:
            raw = raw_answers.get("__rating__")
            if not isinstance(raw, dict):
                raw = raw_answers.get("rating")
            if not isinstance(raw, dict):
                raise RuntimeError("JEV response is missing the rating answer")
            choice = _resolve_choice(raw, rating_spec.labels, kind="rating")
            position = rating_spec.labels.index(choice) + 1
            probabilities = _probabilities(raw, rating_spec.labels)
            expected = None
            if probabilities:
                total = sum(probabilities.values())
                if total > 0:
                    expected = round(
                        sum(
                            (rating_spec.labels.index(label) + 1) * value
                            for label, value in probabilities.items()
                            if label in rating_spec.labels
                        )
                        / total,
                        2,
                    )
            rating_answer = RatingAnswer(
                rating=position,
                confidence=_as_confidence(raw),
                probabilities=probabilities,
                expected=expected,
            )

        return MultiGroupClassification(
            answers=answers,
            rating=rating_answer,
            model=str(response.get("model") or self.model),
            provider=self.provider_name,
            size=f"{out_width}x{out_height}",
        )
