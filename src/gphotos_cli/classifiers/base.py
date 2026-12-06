"""Core data model for the composable ``gphotos classify`` engine.

The engine is built from two orthogonal pieces:

* :class:`ClassGroup` describes one mutually-exclusive label set (a "question")
  plus the album/keep/archive semantics attached to its labels.
* :class:`RatingSpec` describes a rating scale (1..5 stars by default) that can
  be produced either by a continuous rater (LAION) or a vision LLM (JEV).

Both are plain dataclasses so callers (CLI, tests, other tools) can build them
dynamically without inheriting from a provider class.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..rate import DEFAULT_THRESHOLDS, RATING_ALBUMS_DEFAULT

# Default confidence below which a group's answer is routed to manual confirm.
DEFAULT_GROUP_THRESHOLD = 0.55

# Labels used by the built-in star rating scale.
RATING_LABELS: tuple[str, ...] = ("1", "2", "3", "4", "5")

# Legacy 4-class labels, kept for the ``legacy``/``basic`` preset.
VALID_CHOICES = ("lab", "selfie", "food", "other")

# Google Photos' eight native document types.
DOCUMENT_TYPES: tuple[str, ...] = (
    "Books & magazines",
    "Event information",
    "Identity",
    "Notes",
    "Payment methods",
    "Receipts",
    "Recipes & menus",
    "Social",
)


@dataclass
class ClassGroup:
    """One mutually-exclusive classification question.

    ``criteria`` maps a label to the visual description shown to the classifier.
    ``albums`` optionally maps a label to the album the CLI should place matching
    photos into; labels without an album are classification-only.

    ``skip_rating_labels`` labels are not sent to the aesthetic rater (e.g.
    documents and album covers), while ``keep_timeline_labels`` may stay on the
    main timeline when their rating is at least the configured minimum.
    ``always_keep_timeline_labels`` stay regardless of rating, and
    ``document_labels`` route the photo through the document action.
    """

    name: str
    instructions: str
    criteria: dict[str, str]
    albums: dict[str, str] = field(default_factory=dict)
    threshold: float | None = None
    skip_rating_labels: tuple[str, ...] = ()
    keep_timeline_labels: tuple[str, ...] = ()
    always_keep_timeline_labels: tuple[str, ...] = ()
    document_labels: tuple[str, ...] = ()
    document_group: bool = False

    def __post_init__(self) -> None:
        if not self.name.strip():
            raise ValueError("class group name must be non-empty")
        if self.name == "__rating__":
            raise ValueError("class group name '__rating__' is reserved for rating questions")
        if not isinstance(self.criteria, dict) or not self.criteria:
            raise ValueError(f"class group {self.name!r} requires a non-empty criteria mapping")
        if self.threshold is not None and not 0.0 <= float(self.threshold) <= 1.0:
            raise ValueError(
                f"class group {self.name!r} threshold must be between 0 and 1"
            )
        self.criteria = {str(k): str(v) for k, v in self.criteria.items()}
        self.albums = {str(k): str(v) for k, v in (self.albums or {}).items()}
        self.skip_rating_labels = tuple(str(v) for v in self.skip_rating_labels)
        self.keep_timeline_labels = tuple(str(v) for v in self.keep_timeline_labels)
        self.always_keep_timeline_labels = tuple(
            str(v) for v in self.always_keep_timeline_labels
        )
        self.document_labels = tuple(str(v) for v in self.document_labels)

    @property
    def labels(self) -> tuple[str, ...]:
        return tuple(self.criteria.keys())

    def album_for(self, label: str | None) -> str | None:
        if label is None:
            return None
        return self.albums.get(label)

    def effective_threshold(self, default: float = DEFAULT_GROUP_THRESHOLD) -> float:
        return default if self.threshold is None else float(self.threshold)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "labels": list(self.labels),
            "albums": dict(self.albums),
            "threshold": self.threshold,
            "skipRatingLabels": list(self.skip_rating_labels),
            "keepTimelineLabels": list(self.keep_timeline_labels),
            "alwaysKeepTimelineLabels": list(self.always_keep_timeline_labels),
            "documentLabels": list(self.document_labels),
            "documentGroup": self.document_group,
        }


@dataclass
class RatingSpec:
    """A rating scale produced by a continuous rater or a vision LLM."""

    name: str
    labels: tuple[str, ...] = RATING_LABELS
    albums: dict[int, str] = field(default_factory=lambda: dict(RATING_ALBUMS_DEFAULT))
    thresholds: tuple[float, float, float, float] = DEFAULT_THRESHOLDS
    instructions: str = ""
    criteria: dict[str, str] = field(default_factory=dict)
    min_keep_rating: int = 3

    def __post_init__(self) -> None:
        if not self.name.strip():
            raise ValueError("rating spec name must be non-empty")
        self.labels = tuple(str(v) for v in self.labels)
        if not self.labels:
            raise ValueError(f"rating spec {self.name!r} requires at least one label")
        self.albums = {int(k): str(v) for k, v in (self.albums or {}).items()}
        if len(self.thresholds) != 4:
            raise ValueError("rating spec thresholds must contain exactly 4 values")
        self.thresholds = tuple(float(v) for v in self.thresholds)  # type: ignore[assignment]
        if any(a >= b for a, b in zip(self.thresholds, self.thresholds[1:])):
            raise ValueError("rating spec thresholds must be strictly ascending")
        self.criteria = {str(k): str(v) for k, v in (self.criteria or {}).items()}
        self.min_keep_rating = max(1, min(int(self.min_keep_rating), len(self.labels)))

    @property
    def max_rating(self) -> int:
        return len(self.labels)

    def album_for(self, rating: int | None) -> str | None:
        if rating is None:
            return None
        return self.albums.get(int(rating))

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "labels": list(self.labels),
            "albums": {str(k): v for k, v in self.albums.items()},
            "thresholds": list(self.thresholds),
            "minKeepRating": self.min_keep_rating,
        }


@dataclass
class GroupAnswer:
    """Normalized answer for one :class:`ClassGroup`."""

    group: str
    choice: str
    confidence: float
    probabilities: dict[str, float] = field(default_factory=dict)


@dataclass
class RatingAnswer:
    """Normalized rating answer (1-based position on the rating scale)."""

    rating: int | None
    confidence: float = 0.0
    probabilities: dict[str, float] = field(default_factory=dict)
    expected: float | None = None


@dataclass
class MultiGroupClassification:
    """One classifier call's answers for every requested group plus optional rating."""

    answers: dict[str, GroupAnswer] = field(default_factory=dict)
    rating: RatingAnswer | None = None
    model: str = ""
    provider: str = ""
    size: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def answer_for(self, group: str) -> GroupAnswer | None:
        return self.answers.get(group)


class BaseClassifier(ABC):
    """Interface implemented by visual multi-group classifier backends."""

    provider_name: str = ""
    default_model: str = ""
    description: str = ""
    model_prefixes: tuple[str, ...] = ()

    def __init__(self, *, model: str, endpoint: str = "", timeout: int = 30) -> None:
        self.model = model
        self.endpoint = endpoint
        self.timeout = timeout

    @classmethod
    def matches_model_name(cls, model_name: str) -> bool:
        low = model_name.strip().lower()
        return any(low.startswith(prefix) for prefix in cls.model_prefixes)

    @classmethod
    @abstractmethod
    def from_env(
        cls,
        *,
        model: str | None,
        timeout: int,
        dotenv: dict[str, str],
        env_path: Path,
    ) -> "BaseClassifier":
        """Instantiate using process env with dotenv fallback."""

    @classmethod
    @abstractmethod
    def describe(cls, dotenv: dict[str, str]) -> dict[str, Any]:
        """Return metadata and configuration readiness for ``--list-models``."""

    @abstractmethod
    def classify_groups(
        self,
        img_path: Path,
        groups: list[ClassGroup],
        *,
        rating_spec: RatingSpec | None = None,
    ) -> MultiGroupClassification:
        """Classify one image into every group (and optionally rate it)."""


class BaseRater(ABC):
    """Interface implemented by standalone rating backends (e.g. LAION)."""

    rater_name: str = ""
    kind: str = "continuous"

    @abstractmethod
    def rate(
        self,
        items: list[tuple[str, Path]],
        *,
        rating_spec: RatingSpec,
    ) -> list[dict[str, Any]]:
        """Return one rating result per ``(key, path)`` item, in input order."""

    @abstractmethod
    def describe(self) -> dict[str, Any]:
        """Return metadata for ``--list-models``."""
