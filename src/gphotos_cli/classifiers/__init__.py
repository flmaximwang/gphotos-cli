"""Composable classify engine: class groups, rating specs and classifier registry.

Public surface used by :mod:`gphotos_cli.classify`:

* :class:`ClassGroup`, :class:`RatingSpec` and the normalized answer objects.
* ``parse_class_group`` / ``parse_rating_spec`` for the ``--classes`` and
  ``--rate`` CLI values.
* ``create_classifier`` and the provider registry (currently ``jev``).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .base import (
    DEFAULT_GROUP_THRESHOLD,
    DOCUMENT_TYPES,
    RATING_LABELS,
    VALID_CHOICES,
    BaseClassifier,
    BaseRater,
    ClassGroup,
    GroupAnswer,
    MultiGroupClassification,
    RatingAnswer,
    RatingSpec,
)
from .jev import JevClassifier, prepare_jpeg_image
from .presets import (
    ALWAYS_KEEP_TIMELINE_THEMES_DEFAULT,
    CLASS_PRESETS,
    KEEP_TIMELINE_MIN_RATING_DEFAULT,
    KEEP_TIMELINE_THEMES_DEFAULT,
    RATING_PRESETS,
    THEME_ALBUMS_DEFAULT,
    THEME_CHOICES,
    build_rating_album_map,
    build_theme_album_map,
    document_type_class_group,
    legacy_class_group,
    list_class_presets,
    list_rating_presets,
    parse_class_group,
    parse_rating_spec,
    stars_rating_spec,
    theme_class_group,
)

DEFAULT_CLASSIFIER = "jev"

_PROVIDERS: dict[str, type[BaseClassifier]] = {}


def register_classifier(cls: type[BaseClassifier]) -> None:
    name = cls.provider_name.strip().lower()
    if not name:
        raise ValueError(f"classifier class {cls.__name__} must set provider_name")
    _PROVIDERS[name] = cls


register_classifier(JevClassifier)


def get_classifier_names() -> list[str]:
    return sorted(_PROVIDERS.keys())


def parse_classifier_spec(model_spec: str | None) -> tuple[str, str | None]:
    """Resolve a ``--classifier`` value into ``(provider, model_or_none)``."""
    spec = (model_spec or "").strip()
    if not spec:
        return DEFAULT_CLASSIFIER, None

    low = spec.lower()
    if low in _PROVIDERS:
        return low, None

    for separator in (":", "/"):
        if separator in spec:
            head, tail = spec.split(separator, 1)
            head_low = head.strip().lower()
            if head_low in _PROVIDERS:
                return head_low, tail.strip() or None
            raise ValueError(
                f"unknown classifier {head_low!r} in {spec!r} "
                f"(supported: {', '.join(get_classifier_names())})"
            )

    for name, cls in _PROVIDERS.items():
        if cls.matches_model_name(spec):
            return name, spec

    raise ValueError(
        f"cannot resolve classifier {spec!r} "
        f"(supported: {', '.join(get_classifier_names())}; "
        "use '<provider>' or '<provider>:<model>')"
    )


def create_classifier(
    *,
    model_spec: str | None = None,
    timeout: int = 30,
    dotenv: dict[str, str] | None = None,
    env_path: Path | None = None,
) -> BaseClassifier:
    provider_name, model_name = parse_classifier_spec(model_spec)
    cls = _PROVIDERS[provider_name]
    return cls.from_env(
        model=model_name,
        timeout=timeout,
        dotenv=dotenv or {},
        env_path=env_path or Path(".env"),
    )


def list_classifiers(dotenv: dict[str, str] | None = None) -> list[dict[str, Any]]:
    return [_PROVIDERS[name].describe(dotenv or {}) for name in get_classifier_names()]


__all__ = [
    "ALWAYS_KEEP_TIMELINE_THEMES_DEFAULT",
    "BaseClassifier",
    "BaseRater",
    "CLASS_PRESETS",
    "ClassGroup",
    "DEFAULT_CLASSIFIER",
    "DEFAULT_GROUP_THRESHOLD",
    "DOCUMENT_TYPES",
    "GroupAnswer",
    "JevClassifier",
    "KEEP_TIMELINE_MIN_RATING_DEFAULT",
    "KEEP_TIMELINE_THEMES_DEFAULT",
    "MultiGroupClassification",
    "RATING_LABELS",
    "RATING_PRESETS",
    "RatingAnswer",
    "RatingSpec",
    "THEME_ALBUMS_DEFAULT",
    "THEME_CHOICES",
    "VALID_CHOICES",
    "build_rating_album_map",
    "build_theme_album_map",
    "create_classifier",
    "document_type_class_group",
    "get_classifier_names",
    "legacy_class_group",
    "list_class_presets",
    "list_classifiers",
    "list_rating_presets",
    "parse_class_group",
    "parse_classifier_spec",
    "parse_rating_spec",
    "prepare_jpeg_image",
    "register_classifier",
    "stars_rating_spec",
    "theme_class_group",
]
