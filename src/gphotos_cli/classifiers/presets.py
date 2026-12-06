"""Built-in class groups and rating specs for the composable classify engine.

This module owns the prompt text (instructions + criteria) that used to be
hard-wired to the old ``--mode 3d`` workflow, now expressed as reusable
``ClassGroup`` presets.  Everything can be overridden from ``config.json``.
"""

from __future__ import annotations

import re
from typing import Any

from ..rate import (
    DEFAULT_THRESHOLDS,
    RATING_ALBUMS_DEFAULT,
    parse_thresholds,
)
from .base import (
    DOCUMENT_TYPES,
    RATING_LABELS,
    ClassGroup,
    RatingSpec,
)

# ---------------------------------------------------------------------------
# Album defaults
# ---------------------------------------------------------------------------

THEME_ALBUMS_DEFAULT: dict[str, str] = {
    "lab": "📌 实验室",
    "food_home": "📌吃饭",
    "food_restaurant": "📌餐馆",
    "selfie": "📌自拍",
    "group_photo": "📌合影",
    "portrait": "📌肖像",
    "appearance": "📌形象",
    "animal": "📌动物",
    "plant": "📌植物",
    "object": "📌器物",
    "anecdote": "📌轶事",
    "landscape": "📌风景",
    "cover": "📌封面",
}

THEME_CHOICES = tuple(THEME_ALBUMS_DEFAULT.keys()) + ("document",)

KEEP_TIMELINE_THEMES_DEFAULT = ("portrait", "landscape")
ALWAYS_KEEP_TIMELINE_THEMES_DEFAULT = ("cover",)
KEEP_TIMELINE_MIN_RATING_DEFAULT = 3

LEGACY_ALBUMS_DEFAULT: dict[str, str] = {
    "lab": "📌 实验室",
    "selfie": "📌自拍",
    "food": "📌吃饭",
    "other": "📌其他",
}

CLASS_PRESETS = ("theme", "document_type", "legacy", "basic")
RATING_PRESETS = ("stars", "1-5", "aesthetic")
DOCUMENT_GROUP_LABELS = ("none",) + DOCUMENT_TYPES


# ---------------------------------------------------------------------------
# Rich prompt text (kept byte-for-byte compatible with the original 3D flow)
# ---------------------------------------------------------------------------

CLASSIFY_LEGACY_INSTRUCTIONS = (
    "Classify the primary subject of `photo` into the single best album category. "
    "Priority rules: "
    "1) If the photo is primarily a selfie, human portrait, face close-up, or group photo of people "
    "(even if taken inside a lab or restaurant), choose `selfie`. "
    "2) If the photo is primarily a meal, dish, drink, dessert, or restaurant food, choose `food`. "
    "3) If the photo is primarily laboratory or scientific research content (lab bench, instruments, "
    "pipettes, tubes, culture plates, gel/electrophoresis, microscope images, cell/animal room, "
    "lab consumables/reagents, experimental whiteboards/notes/charts/screens), choose `lab`. "
    "4) Otherwise choose `other`."
)

CLASSIFY_LEGACY_CRITERIA = {
    "lab": (
        "Laboratory or scientific research scene: lab bench, instruments, pipettes, tubes, "
        "plates, electrophoresis/gel, microscope capture, animal/cell room, reagents/consumables, "
        "experimental notes, whiteboard formulas, or scientific data screens."
    ),
    "selfie": (
        "Selfie, human portrait, close-up of a person's face, or group photo where people are "
        "the primary subject."
    ),
    "food": (
        "Meal, dish, snack, dessert, drink, coffee/tea, restaurant table, or food close-up."
    ),
    "other": (
        "Anything else that does not clearly belong to lab, selfie, or food (e.g., scenery, "
        "street view, buildings, pets, unrelated screenshots, receipts, random everyday objects)."
    ),
}

THEME_INSTRUCTIONS = (
    "Classify the primary subject/theme of `photo` into the SINGLE best category. "
    "Follow these disambiguation rules carefully: "
    "1) Designed/styled trip or album cover graphic / title card (e.g. minimalist card or poster "
    "showing a date and destination/trip name like '2025/10/01 国清寺' intended as an album divider/cover) -> `cover` "
    "(do NOT classify trip cover cards as `document`). "
    "2) Pure information/document captures (receipts, invoices, tickets, boarding passes, IDs/cards, "
    "book/magazine pages, menus, QR/payment codes, handwritten/printed notes, presentation slides, "
    "chat/app/web screenshots) -> `document`. "
    "3) Laboratory / scientific research scenes (lab bench, pipettes, tubes, culture plates, gels, "
    "microscope captures, lab instruments, cell/animal facility, reagents, experimental data) -> `lab`. "
    "4) Food/drinks: distinguish `food_home` (home-cooked meal, homemade dish, domestic kitchen/home table) "
    "vs `food_restaurant` (restaurant, cafe, bakery, street food, canteen, takeout/commercial packaging). "
    "5) People photos: distinguish `selfie` (self-taken front-camera or arm-extended selfie of oneself), "
    "`group_photo` (2 or more people posing together / family or friends group shot), "
    "`appearance` (outfit/clothing try-on, haircut/hairstyle showcase, grooming/fashion styling check), "
    "and `portrait` (non-selfie portrait of a person photographed by someone else, environmental/candid/artistic portrait). "
    "6) `animal` for pets/wildlife/insects; `plant` for flowers/plants/trees close-ups; "
    "`object` for gadgets, crafts, collectibles, products, tools, tableware, everyday items; "
    "`anecdote` for funny/quirky/surprising moments, humorous signs, amusing everyday stories; "
    "`landscape` for natural scenery, mountains, sea, sky/sunset, city skyline, architecture, landmarks, temples, street views."
)

THEME_CRITERIA: dict[str, str] = {
    "cover": (
        "Trip or album cover image / date-place title card: designed graphic, minimalist typography card, "
        "or styled poster displaying a trip date and location/title (e.g. '2025/10/01 国清寺') used as "
        "a photo album cover or timeline divider."
    ),
    "document": (
        "Document or pure information capture: receipt, invoice, bill, ticket, boarding pass, "
        "ID/passport/certificate, book or magazine page, menu/recipe, bank/payment card, QR code, "
        "notes, presentation slides, or phone/computer screenshot of text/chat/UI."
    ),
    "lab": (
        "Laboratory or scientific research scene: lab bench, instruments, pipettes, tubes, culture plates, "
        "gel/electrophoresis, microscope capture, animal/cell room, reagents/consumables, or lab equipment."
    ),
    "food_home": (
        "Home-cooked meal, homemade dishes, domestic kitchen cooking, or food served on home tableware "
        "in a residential/home dining setting."
    ),
    "food_restaurant": (
        "Restaurant, cafe, bakery, bistro, canteen, street stall, or takeout meal, dish, dessert, "
        "or drink in commercial dining tableware, packaging, or a dining venue."
    ),
    "selfie": (
        "Selfie taken by the subject themselves: front-camera close-up, arm-extended camera angle, "
        "or casual mirror selfie focused on the person's face."
    ),
    "group_photo": (
        "Group photo of 2 or more people together (family, friends, colleagues, couple, or gathering "
        "posing together as the main subject)."
    ),
    "portrait": (
        "Non-selfie portrait of a person photographed by someone else: candid, posed, half-body, "
        "full-body, or environmental portrait (not a selfie, not a multi-person group shot, not a styling check)."
    ),
    "appearance": (
        "Personal styling or appearance check: outfit/clothing try-on, dressing mirror check, "
        "haircut/hairstyle showcase, barber/salon result, or fashion/grooming focus."
    ),
    "animal": (
        "Animals, pets (cats, dogs), birds, fish, insects, or wildlife as the primary subject."
    ),
    "plant": (
        "Plants, flowers, blossoms, foliage, potted plants, bonsai, or tree/botanical close-ups."
    ),
    "object": (
        "Everyday physical objects, crafts, collectibles, digital gadgets, watches, tools, ceramics, "
        "toys, shopping/unboxing items, or still-life product close-ups."
    ),
    "anecdote": (
        "Funny, quirky, surprising, ironic, or amusing everyday moment, humorous sign/notice, "
        "unexpected sight, or meme-like real-life anecdote."
    ),
    "landscape": (
        "Scenery and places: natural landscapes, mountains, ocean, sky/sunset, parks, city skylines, "
        "architecture, temples, historical landmarks, night views, or scenic street photography."
    ),
}

DOCUMENT_TYPE_INSTRUCTIONS = (
    "If `photo` is a document, screenshot, or informational capture, choose the single best "
    "Google Photos Documents category; if `photo` is NOT a document/info capture, choose `none`."
)

DOCUMENT_TYPE_CRITERIA: dict[str, str] = {
    "none": "Not a document, receipt, ticket, note, card, menu, book page, or informational screenshot.",
    "Books & magazines": "Book page, magazine spread, printed article, textbook, or publication cover/excerpt.",
    "Event information": "Event ticket, concert/museum pass, boarding pass, train/flight itinerary, poster, or event schedule.",
    "Identity": "ID card, passport, driver's license, student/work badge, diploma, visa, or official certificate.",
    "Notes": "Handwritten or typed notes, whiteboard, blackboard, presentation slides/PPT, study material, or reference diagram.",
    "Payment methods": "Credit/debit/bank card, payment QR code, transit card, or financial account card.",
    "Receipts": "Paper or digital receipt, invoice, tax fapiao, order confirmation, shipping slip, or bill.",
    "Recipes & menus": "Restaurant menu, cafe drink board, price list of dishes, or cooking recipe.",
    "Social": "Chat/messaging screenshot, social media post, profile/contact card, or business card.",
}

RATING_INSTRUCTIONS = (
    "Rate the photographic, aesthetic, and keepsake quality of `photo` on a 1-to-5 star scale "
    "(1 = lowest, 5 = highest). Be calibrated and practical: a 3-star photo is simply decent/acceptable "
    "(clear focus, reasonable exposure/framing, pleasant enough to keep on the main photo timeline); "
    "reserve 1-2 for blurry, messy, accidental, poor-lighting, or mundane utility snapshots; "
    "reserve 4-5 for genuinely strong composition, lighting, color, emotion, or memorable scenes."
)

RATING_CRITERIA: dict[str, str] = {
    "1": "1 star (⭐️): unusable, blurry/out-of-focus, accidental shot, severe exposure issue, or pure throwaway utility snap.",
    "2": "2 stars (⭐️⭐️): below average casual snapshot; cluttered framing, flat/poor lighting, or routine record not worth displaying on main timeline.",
    "3": "3 stars (⭐️⭐️⭐️): decent/acceptable ('过得去'); sharp subject, clean exposure and framing, pleasant enough to keep on main timeline.",
    "4": "4 stars (⭐️⭐️⭐️⭐️): good photo; strong composition, pleasing lighting/colors, expressive moment, or attractive scenery/portrait.",
    "5": "5 stars (⭐️⭐️⭐️⭐️⭐️): outstanding/gallery-worthy; exceptional light, framing, atmosphere, or deeply memorable standout photograph.",
}


# ---------------------------------------------------------------------------
# Config-driven album / keep-list maps
# ---------------------------------------------------------------------------


def build_theme_album_map(cfg: dict[str, Any] | None = None) -> dict[str, str]:
    """Theme label -> album, honouring ``themeAlbums`` and legacy album keys."""
    cfg = cfg or {}
    merged = dict(THEME_ALBUMS_DEFAULT)
    overrides = cfg.get("themeAlbums")
    if isinstance(overrides, dict):
        for key, value in overrides.items():
            if value:
                merged[str(key)] = str(value)
    if cfg.get("album"):
        merged["lab"] = str(cfg["album"])
    if cfg.get("selfieAlbum"):
        merged["selfie"] = str(cfg["selfieAlbum"])
    if cfg.get("foodAlbum"):
        merged["food_home"] = str(cfg["foodAlbum"])
    return merged


def build_rating_album_map(cfg: dict[str, Any] | None = None) -> dict[int, str]:
    """1..5 -> album, honouring ``ratingAlbums``."""
    cfg = cfg or {}
    merged = dict(RATING_ALBUMS_DEFAULT)
    overrides = cfg.get("ratingAlbums")
    if isinstance(overrides, dict):
        for key, value in overrides.items():
            try:
                merged[int(key)] = str(value)
            except (TypeError, ValueError):
                continue
    return merged


def _cfg_thresholds(cfg: dict[str, Any] | None) -> tuple[float, float, float, float]:
    cfg = cfg or {}
    raw = cfg.get("laionThresholds")
    if raw is None:
        return DEFAULT_THRESHOLDS
    try:
        return parse_thresholds(raw)
    except ValueError:
        return DEFAULT_THRESHOLDS


def _cfg_keep_min_rating(cfg: dict[str, Any] | None) -> int:
    cfg = cfg or {}
    try:
        return int(cfg.get("keepTimelineMinRating", KEEP_TIMELINE_MIN_RATING_DEFAULT))
    except (TypeError, ValueError):
        return KEEP_TIMELINE_MIN_RATING_DEFAULT


# ---------------------------------------------------------------------------
# Preset builders
# ---------------------------------------------------------------------------


def theme_class_group(cfg: dict[str, Any] | None = None) -> ClassGroup:
    cfg = cfg or {}
    keep = cfg.get("keepTimelineThemes")
    always_keep = cfg.get("alwaysKeepTimelineThemes")
    return ClassGroup(
        name="theme",
        instructions=THEME_INSTRUCTIONS,
        criteria=dict(THEME_CRITERIA),
        albums=build_theme_album_map(cfg),
        skip_rating_labels=("document", "cover"),
        keep_timeline_labels=tuple(keep) if keep else KEEP_TIMELINE_THEMES_DEFAULT,
        always_keep_timeline_labels=(
            tuple(always_keep) if always_keep else ALWAYS_KEEP_TIMELINE_THEMES_DEFAULT
        ),
        document_labels=("document",),
    )


def document_type_class_group(cfg: dict[str, Any] | None = None) -> ClassGroup:
    return ClassGroup(
        name="document_type",
        instructions=DOCUMENT_TYPE_INSTRUCTIONS,
        criteria=dict(DOCUMENT_TYPE_CRITERIA),
        albums={},
        document_group=True,
    )


def legacy_class_group(cfg: dict[str, Any] | None = None) -> ClassGroup:
    cfg = cfg or {}
    albums = dict(LEGACY_ALBUMS_DEFAULT)
    if cfg.get("album"):
        albums["lab"] = str(cfg["album"])
    if cfg.get("selfieAlbum"):
        albums["selfie"] = str(cfg["selfieAlbum"])
    if cfg.get("foodAlbum"):
        albums["food"] = str(cfg["foodAlbum"])
    return ClassGroup(
        name="legacy",
        instructions=CLASSIFY_LEGACY_INSTRUCTIONS,
        criteria=dict(CLASSIFY_LEGACY_CRITERIA),
        albums=albums,
    )


def stars_rating_spec(
    cfg: dict[str, Any] | None = None,
    thresholds: tuple[float, float, float, float] | None = None,
) -> RatingSpec:
    cfg = cfg or {}
    return RatingSpec(
        name="stars",
        labels=RATING_LABELS,
        albums=build_rating_album_map(cfg),
        thresholds=thresholds if thresholds is not None else _cfg_thresholds(cfg),
        instructions=RATING_INSTRUCTIONS,
        criteria=dict(RATING_CRITERIA),
        min_keep_rating=_cfg_keep_min_rating(cfg),
    )


# ---------------------------------------------------------------------------
# Parsing: --classes
# ---------------------------------------------------------------------------


def _default_instructions(name: str, labels: tuple[str, ...]) -> str:
    joined = ", ".join(f"`{label}`" for label in labels)
    return (
        f"Classify the primary subject of `photo` for the `{name}` group into the single best "
        f"category among: {joined}. Choose exactly one label based on the visual content and do "
        "not invent labels."
    )


def _group_from_config(name: str, entry: dict[str, Any]) -> ClassGroup:
    criteria_raw = entry.get("criteria")
    criteria: dict[str, str] = {}
    if isinstance(criteria_raw, dict) and criteria_raw:
        criteria = {str(k): str(v) for k, v in criteria_raw.items()}
    else:
        labels_raw = entry.get("labels")
        if isinstance(labels_raw, dict) and labels_raw:
            criteria = {str(k): str(v) for k, v in labels_raw.items()}
        elif isinstance(labels_raw, (list, tuple)) and labels_raw:
            criteria = {
                str(label): f"Images whose primary subject clearly matches the `{label}` category."
                for label in labels_raw
            }
    if not criteria:
        raise ValueError(
            f"classGroups[{name!r}] must define a non-empty 'criteria' mapping or 'labels' list"
        )

    albums_raw = entry.get("albums")
    albums = (
        {str(k): str(v) for k, v in albums_raw.items() if v}
        if isinstance(albums_raw, dict)
        else {}
    )
    return ClassGroup(
        name=str(entry.get("name") or name),
        instructions=str(entry.get("instructions") or _default_instructions(name, tuple(criteria))),
        criteria=criteria,
        albums=albums,
        threshold=float(entry["threshold"]) if entry.get("threshold") is not None else None,
        skip_rating_labels=tuple(entry.get("skipRatingLabels") or ()),
        keep_timeline_labels=tuple(entry.get("keepTimelineLabels") or ()),
        always_keep_timeline_labels=tuple(entry.get("alwaysKeepTimelineLabels") or ()),
        document_labels=tuple(entry.get("documentLabels") or ()),
        document_group=bool(entry.get("documentGroup", False)),
    )


def _parse_inline_group(spec: str, index: int) -> ClassGroup:
    name = f"group_{index + 1}"
    body = spec.strip()
    if "=" in body:
        name, body = body.split("=", 1)
        name = name.strip()
        body = body.strip()
        if not name:
            raise ValueError(f"inline class group {spec!r} has an empty name")
        if name == "__rating__":
            raise ValueError("class group name '__rating__' is reserved for rating questions")

    if not body:
        raise ValueError(f"inline class group {spec!r} has no labels")

    separator = "|" if "|" in body else ","
    criteria: dict[str, str] = {}
    for item in body.split(separator):
        item = item.strip()
        if not item:
            continue
        if ":" in item:
            label, description = item.split(":", 1)
            label = label.strip()
            description = description.strip()
        else:
            label = item
            description = ""
        if not label:
            continue
        if not description:
            description = f"Images whose primary subject clearly matches the `{label}` category."
        criteria[label] = description

    if not criteria:
        raise ValueError(f"inline class group {spec!r} has no labels")

    return ClassGroup(
        name=name,
        instructions=_default_instructions(name, tuple(criteria)),
        criteria=criteria,
        albums={},
    )


def available_class_presets(cfg: dict[str, Any] | None = None) -> tuple[str, ...]:
    cfg = cfg or {}
    config_groups = cfg.get("classGroups")
    extra = tuple(config_groups.keys()) if isinstance(config_groups, dict) else ()
    return CLASS_PRESETS + extra


def parse_class_group(
    spec: str,
    cfg: dict[str, Any] | None = None,
    *,
    index: int = 0,
) -> ClassGroup:
    """Parse one ``--classes`` value into a :class:`ClassGroup`.

    Resolution order: config ``classGroups`` -> built-in preset -> inline
    ``name=label1,label2`` / ``label1:desc|label2:desc`` -> clear error.
    """
    cfg = cfg or {}
    raw = (spec or "").strip()
    if not raw:
        raise ValueError("empty --classes value")

    config_groups = cfg.get("classGroups")
    if isinstance(config_groups, dict) and raw in config_groups:
        entry = config_groups[raw]
        if not isinstance(entry, dict):
            raise ValueError(f"classGroups[{raw!r}] must be an object")
        return _group_from_config(raw, entry)

    low = raw.lower()
    if low == "theme":
        return theme_class_group(cfg)
    if low == "document_type":
        return document_type_class_group(cfg)
    if low in ("legacy", "basic"):
        return legacy_class_group(cfg)

    # Inline spec: "name=..." or a bare comma-separated label list.
    if "=" in raw or "," in raw:
        return _parse_inline_group(raw, index)

    presets = ", ".join(CLASS_PRESETS)
    configured = ", ".join(config_groups.keys()) if isinstance(config_groups, dict) and config_groups else "none"
    raise ValueError(
        f"unknown class group {spec!r}. Built-in presets: {presets}; config classGroups: {configured}. "
        "Inline syntax: 'name=label1,label2' or 'name=label1:description|label2:description' "
        "(a bare 'label1,label2' list is auto-named group_N)."
    )


# ---------------------------------------------------------------------------
# Parsing: --rate
# ---------------------------------------------------------------------------


def _rating_from_config(
    name: str, entry: dict[str, Any], cfg: dict[str, Any] | None = None
) -> RatingSpec:
    labels_raw = entry.get("labels") or RATING_LABELS
    if isinstance(labels_raw, dict):
        labels = tuple(str(label) for label in labels_raw)
    else:
        labels = tuple(str(label) for label in labels_raw)
    if not labels:
        raise ValueError(f"ratingGroups[{name!r}] has no labels")

    defaults = build_rating_album_map(cfg or {})
    albums_raw = entry.get("albums") if isinstance(entry.get("albums"), dict) else {}
    albums: dict[int, str] = {}
    for position, label in enumerate(labels, start=1):
        value = albums_raw.get(label, albums_raw.get(str(position)))
        if value is None:
            value = defaults.get(position, "⭐️" * position)
        albums[position] = str(value)

    thresholds_raw = entry.get("thresholds")
    if thresholds_raw is None:
        thresholds = _cfg_thresholds({})
    else:
        thresholds = parse_thresholds(thresholds_raw)

    criteria_raw = entry.get("criteria")
    criteria = (
        {str(k): str(v) for k, v in criteria_raw.items()}
        if isinstance(criteria_raw, dict)
        else {}
    )
    if not criteria:
        criteria = {
            str(position): f"Rate the photo as {label}."
            for position, label in enumerate(labels, start=1)
        }

    try:
        min_keep = int(entry.get("minKeepRating", KEEP_TIMELINE_MIN_RATING_DEFAULT))
    except (TypeError, ValueError):
        min_keep = KEEP_TIMELINE_MIN_RATING_DEFAULT

    return RatingSpec(
        name=str(entry.get("name") or name),
        labels=labels,
        albums=albums,
        thresholds=thresholds,
        instructions=str(
            entry.get("instructions")
            or "Rate the photographic and aesthetic quality of `photo` on the requested scale."
        ),
        criteria=criteria,
        min_keep_rating=min_keep,
    )


def _parse_inline_rating(spec: str) -> RatingSpec:
    name, body = spec.split("=", 1)
    name = name.strip() or "rating"
    items = [item.strip() for item in body.replace("|", ",").split(",") if item.strip()]
    if not items:
        raise ValueError(f"inline rating spec {spec!r} has no labels")

    labels: list[str] = []
    albums: dict[int, str] = {}
    for position, item in enumerate(items, start=1):
        if ":" in item:
            label, album = item.split(":", 1)
            label = label.strip()
            album = album.strip()
        else:
            label = item
            album = ""
        if not label:
            raise ValueError(f"inline rating spec {spec!r} has an empty label")
        labels.append(label)
        albums[position] = album or RATING_ALBUMS_DEFAULT.get(position, "⭐️" * position)

    criteria = {
        str(position): f"Rate the photo as `{label}`."
        for position, label in enumerate(labels, start=1)
    }
    return RatingSpec(
        name=name,
        labels=tuple(labels),
        albums=albums,
        thresholds=DEFAULT_THRESHOLDS,
        instructions=(
            "Rate the photographic and aesthetic quality of `photo` on the requested scale; "
            "choose exactly one of the provided labels."
        ),
        criteria=criteria,
        min_keep_rating=KEEP_TIMELINE_MIN_RATING_DEFAULT,
    )


def available_rating_presets(cfg: dict[str, Any] | None = None) -> tuple[str, ...]:
    cfg = cfg or {}
    config_groups = cfg.get("ratingGroups")
    extra = tuple(config_groups.keys()) if isinstance(config_groups, dict) else ()
    return RATING_PRESETS + extra


def parse_rating_spec(spec: str, cfg: dict[str, Any] | None = None) -> RatingSpec:
    """Parse one ``--rate`` value into a :class:`RatingSpec`."""
    cfg = cfg or {}
    raw = (spec or "").strip()
    if not raw:
        raise ValueError("empty --rate value")

    config_groups = cfg.get("ratingGroups")
    if isinstance(config_groups, dict) and raw in config_groups:
        entry = config_groups[raw]
        if not isinstance(entry, dict):
            raise ValueError(f"ratingGroups[{raw!r}] must be an object")
        return _rating_from_config(raw, entry, cfg)

    low = raw.lower()
    if low in ("stars", "1-5", "aesthetic"):
        return stars_rating_spec(cfg)

    if low.startswith(("stars:", "1-5:", "aesthetic:")):
        _, tail = raw.split(":", 1)
        return stars_rating_spec(cfg, thresholds=parse_thresholds(tail))

    # Inline "name=1:A,2:B,..." (album names optional) or bare four thresholds.
    if "=" in raw:
        return _parse_inline_rating(raw)

    try:
        thresholds = parse_thresholds(raw)
    except ValueError as exc:
        presets = ", ".join(RATING_PRESETS)
        configured = (
            ", ".join(config_groups.keys())
            if isinstance(config_groups, dict) and config_groups
            else "none"
        )
        raise ValueError(
            f"unknown rating spec {spec!r}. Built-in presets: {presets}; config ratingGroups: "
            f"{configured}. Also accepts 'stars:T2,T3,T4,T5', 'T2,T3,T4,T5', or "
            f"'name=1:Album,2:Album,...'. ({exc})"
        ) from exc
    return stars_rating_spec(cfg, thresholds=thresholds)


# ---------------------------------------------------------------------------
# Introspection for --list-presets
# ---------------------------------------------------------------------------


def _is_label(value: str) -> bool:
    return bool(re.fullmatch(r"[A-Za-z0-9 _\-&/]+", value))


def list_class_presets(cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """Describe built-in and config-defined class groups."""
    cfg = cfg or {}
    result: dict[str, Any] = {}
    for name, builder in (
        ("theme", theme_class_group),
        ("document_type", document_type_class_group),
        ("legacy", legacy_class_group),
    ):
        result[name] = builder(cfg).to_dict()
        result[name]["source"] = "builtin"

    config_groups = cfg.get("classGroups")
    if isinstance(config_groups, dict):
        for name, entry in config_groups.items():
            try:
                result[str(name)] = _group_from_config(str(name), entry).to_dict()
                result[str(name)]["source"] = "config"
            except (TypeError, ValueError) as exc:
                result[str(name)] = {"name": str(name), "source": "config", "error": str(exc)}
    return result


def list_rating_presets(cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """Describe built-in and config-defined rating specs."""
    cfg = cfg or {}
    result: dict[str, Any] = {"stars": stars_rating_spec(cfg).to_dict()}
    result["stars"]["source"] = "builtin"
    result["stars"]["aliases"] = ["1-5", "aesthetic"]

    config_groups = cfg.get("ratingGroups")
    if isinstance(config_groups, dict):
        for name, entry in config_groups.items():
            try:
                result[str(name)] = _rating_from_config(str(name), entry).to_dict()
                result[str(name)]["source"] = "config"
            except (TypeError, ValueError) as exc:
                result[str(name)] = {"name": str(name), "source": "config", "error": str(exc)}
    return result
