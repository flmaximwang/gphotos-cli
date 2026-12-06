import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Default persistent state directory (config / ignored / trip state).
 * Override with `GPHOTOS_STATE_DIR`.
 */
export const DEFAULT_STATE_DIR =
  process.env.GPHOTOS_STATE_DIR || join(homedir(), ".config", "gphotos");

/**
 * Default thumbnail cache directory. Override with `GPHOTOS_THUMB_DIR`.
 */
export const DEFAULT_THUMB_DIR =
  process.env.GPHOTOS_THUMB_DIR || join(DEFAULT_STATE_DIR, "thumbs");

export const THEME_ALBUMS = {
  lab: "📌 实验室",
  food_home: "📌吃饭",
  food_restaurant: "📌餐馆",
  selfie: "📌自拍",
  group_photo: "📌合影",
  portrait: "📌肖像",
  appearance: "📌形象",
  animal: "📌动物",
  plant: "📌植物",
  object: "📌器物",
  anecdote: "📌轶事",
  landscape: "📌风景",
  cover: "📌封面",
};

export const RATING_ALBUMS = {
  1: "⭐️",
  2: "⭐️⭐️",
  3: "⭐️⭐️⭐️",
  4: "⭐️⭐️⭐️⭐️",
  5: "⭐️⭐️⭐️⭐️⭐️",
};

export const RATING_ALBUM_LIST = [
  RATING_ALBUMS[1],
  RATING_ALBUMS[2],
  RATING_ALBUMS[3],
  RATING_ALBUMS[4],
  RATING_ALBUMS[5],
];

export const KEEP_TIMELINE_THEMES = ["portrait", "landscape"];
export const ALWAYS_KEEP_TIMELINE_THEMES = ["cover"];
export const KEEP_TIMELINE_MIN_RATING = 3;
export const DEFAULT_DAILY_PREFIX = "日常";
export const DEFAULT_TIMELESS_ALBUM = "随时随地-留念";
export const DEFAULT_BACKFILL_MAX_HOURS = 8;

/**
 * Default resident areas (常驻地).
 *
 * Ships EMPTY on purpose: no real-world location belongs in a generic package.
 * Users describe their own areas in `config.json`. Supported shapes:
 *   - polygon:  { name, keywords?, polygon: [[lat, lng], ...] }  (>= 3 vertices)
 *   - bbox:     { name, keywords?, bbox: [minLat, minLng, maxLat, maxLng] }
 *   - circle:   { name, keywords?, lat, lng, radiusMeters }
 *   - string:   a bare area name (matched against keywords / place names only)
 */
export const DEFAULT_RESIDENT_AREAS = [];

/**
 * Parse an anchor specification into `[lat, lng]`, or `null` when absent/invalid.
 * Accepts `"lat,lng"`, `"lat lng"`, `[lat, lng]`, or `{ lat, lng }`.
 */
export function parseAnchor(raw) {
  if (raw == null) return null;
  let lat;
  let lng;
  if (Array.isArray(raw)) {
    if (raw.length < 2) return null;
    lat = Number(raw[0]);
    lng = Number(raw[1]);
  } else if (typeof raw === "object") {
    lat = Number(raw.lat);
    lng = Number(raw.lng);
  } else {
    const parts = String(raw).trim().split(/[,\s]+/).filter(Boolean);
    if (parts.length < 2) return null;
    lat = Number(parts[0]);
    lng = Number(parts[1]);
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return [lat, lng];
}

/**
 * Distance in meters from the configured anchor to a coordinate.
 * Returns `null` when there is no anchor (the distance-based workflow is disabled).
 */
export function distanceToAnchor(anchor, lat, lng) {
  const a = parseAnchor(anchor);
  if (!a) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return Math.round(meters(a[0], a[1], lat, lng));
}

/**
 * Resolve a state-dir filename, preferring the modern name and falling back to the
 * legacy name for backwards compatibility.
 */
export function resolveStateFile(stateDir, preferredName, legacyName) {
  const preferred = join(stateDir, preferredName);
  if (existsSync(preferred)) return preferred;
  if (legacyName) {
    const legacy = join(stateDir, legacyName);
    if (existsSync(legacy)) return legacy;
  }
  return preferred;
}

export function readJson(filePath, fallback) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function parseRatingFromAlbum(title) {
  const s = String(title || "").trim();
  for (const [score, name] of Object.entries(RATING_ALBUMS)) {
    if (s === name) return Number(score);
  }
  // Tolerate star emoji without variation selector U+FE0F (⭐ vs ⭐️)
  const norm = s.replace(/\uFE0F/g, "");
  if (/^⭐{1,5}$/.test(norm)) return norm.length;
  return null;
}

export function isRatingAlbum(title) {
  return parseRatingFromAlbum(title) !== null;
}

export function loadConfig(runCfg = {}, stateDir = DEFAULT_STATE_DIR) {
  // Backwards-compatible filenames: modern names win, legacy names still work.
  const configPath = resolveStateFile(stateDir, "config.json", "gphotos_lab.config.json");
  const ignoredPath = resolveStateFile(stateDir, "ignored.json", "gphotos_lab_ignored.json");
  const tripStatePath = resolveStateFile(
    stateDir,
    "trip_state.json",
    "gphotos_trip_state.json"
  );
  const fileCfg = readJson(configPath, {});
  const ignoredDb = readJson(ignoredPath, { keys: {} });
  const ignoredKeys = new Set(Object.keys(ignoredDb.keys || {}));

  const themeAlbums = {
    ...THEME_ALBUMS,
    ...(fileCfg.themeAlbums && typeof fileCfg.themeAlbums === "object" ? fileCfg.themeAlbums : {}),
  };
  if (fileCfg.album) themeAlbums.lab = fileCfg.album;
  if (fileCfg.selfieAlbum) themeAlbums.selfie = fileCfg.selfieAlbum;
  if (fileCfg.foodAlbum) themeAlbums.food_home = fileCfg.foodAlbum;

  const ratingAlbums = {
    ...RATING_ALBUMS,
    ...(fileCfg.ratingAlbums && typeof fileCfg.ratingAlbums === "object" ? fileCfg.ratingAlbums : {}),
  };

  const album = themeAlbums.lab;
  const selfieAlbum = themeAlbums.selfie;
  const foodAlbum = themeAlbums.food_home;
  const unclassifiedAlbum = fileCfg.unclassifiedAlbum || "❓未归档";

  const keepTimelineThemes = Array.isArray(fileCfg.keepTimelineThemes)
    ? fileCfg.keepTimelineThemes
    : KEEP_TIMELINE_THEMES;
  const keepTimelineAlbums = keepTimelineThemes.map(t => themeAlbums[t]).filter(Boolean);
  const alwaysKeepTimelineThemes = Array.isArray(fileCfg.alwaysKeepTimelineThemes)
    ? fileCfg.alwaysKeepTimelineThemes
    : ALWAYS_KEEP_TIMELINE_THEMES;
  const alwaysKeepTimelineAlbums = alwaysKeepTimelineThemes
    .map(t => themeAlbums[t])
    .filter(Boolean);
  const keepTimelineMinRating = Number(
    runCfg.keepTimelineMinRating ?? fileCfg.keepTimelineMinRating ?? KEEP_TIMELINE_MIN_RATING
  );

  const residentAreas = Array.isArray(fileCfg.residentAreas)
    ? fileCfg.residentAreas
    : DEFAULT_RESIDENT_AREAS;

  // Accept both the explicit and the short key names for ergonomics.
  const dailyAlbumPrefix = String(
    fileCfg.dailyAlbumPrefix ?? fileCfg.dailyPrefix ?? DEFAULT_DAILY_PREFIX
  );
  const timelessAlbum = String(fileCfg.timelessAlbum || DEFAULT_TIMELESS_ALBUM);
  const locationBackfillMaxHours = Number(
    runCfg.locationBackfillMaxHours ??
      fileCfg.locationBackfillMaxHours ??
      fileCfg.backfillMaxHours ??
      DEFAULT_BACKFILL_MAX_HOURS
  );

  const managedAlbums = [
    ...new Set([
      ...Object.values(themeAlbums),
      ...Object.values(ratingAlbums),
    ].filter(Boolean)),
  ];

  const targetAlbums = Array.isArray(runCfg.albums) && runCfg.albums.length
    ? runCfg.albums.filter(Boolean)
    : runCfg.album
      ? [runCfg.album]
      : [album];

  const config = {
    mode: runCfg.mode || "scan",
    keys: Array.isArray(runCfg.keys) ? runCfg.keys.filter(Boolean) : [],
    // `null` when unconfigured: distance-based filtering then stays disabled.
    anchor: parseAnchor(runCfg.anchor ?? fileCfg.anchor),
    anchorConfigured: parseAnchor(runCfg.anchor ?? fileCfg.anchor) != null,
    radius: Number(runCfg.radius ?? fileCfg.radius ?? 120),
    grayRadius: Number(runCfg.grayRadius ?? fileCfg.grayRadius ?? 250),
    album,
    selfieAlbum,
    foodAlbum,
    unclassifiedAlbum,
    themeAlbums,
    ratingAlbums,
    keepTimelineThemes,
    keepTimelineAlbums,
    alwaysKeepTimelineThemes,
    alwaysKeepTimelineAlbums,
    keepTimelineMinRating,
    residentAreas,
    dailyAlbumPrefix,
    timelessAlbum,
    locationBackfillMaxHours,
    managedAlbums,
    targetAlbum: targetAlbums[0],
    targetAlbums,
    allowNoAlbum: !!runCfg.allowNoAlbum,
    archiveAlbum: runCfg.archiveAlbum || null,
    dryRun: !!runCfg.dryRun,
    days: Number(runCfg.days ?? fileCfg.days ?? 3),
    limit: Number(runCfg.limit ?? fileCfg.limit ?? 0),
    maxScan: Number(runCfg.maxScan ?? fileCfg.maxScan ?? 400),
    concurrency: Math.max(1, Math.min(10, Number(fileCfg.concurrency || 5))),
    thumbDir:
      runCfg.thumbDir ||
      fileCfg.thumbDir ||
      process.env.GPHOTOS_THUMB_DIR ||
      join(stateDir, "thumbs"),
    extra: runCfg.extra || {},
  };

  return {
    config,
    ignoredKeys,
    paths: { stateDir, configPath, ignoredPath, tripStatePath },
  };
}

export function meters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = x => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lng2 - lng1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function labelDate(label) {
  const norm = (label || "").replace(/[\u202f\u00a0]/g, " ");
  const m = norm.match(/- ([A-Z][a-z]{2} \d{1,2}, \d{4}), (\d{1,2}:\d{2}:\d{2} [AP]M)$/);
  if (!m) return null;
  const t = Date.parse(`${m[1]} ${m[2]}`);
  return Number.isFinite(t) ? t : null;
}

export function isCameraLikeNoGps(name) {
  if (!name) return false;
  return /^(IMG_|PXL_|DSC|MVIMG_).*\.(jpe?g|heic|heif|dng)$/i.test(name);
}

export function fmtItem(x) {
  return {
    key: x.key,
    name: x.name,
    when: x.ts ? new Date(x.ts).toISOString() : null,
    ts: x.ts || null,
    tzOffsetMs: typeof x.tzOffsetMs === "number" ? x.tzOffsetMs : null,
    dist: x.dist ?? null,
    lat: x.lat ?? x.locationLat ?? null,
    lng: x.lng ?? x.locationLng ?? null,
    hasCameraGps: Boolean(x.hasCameraGps),
    locationName: x.locationName || null,
    locationHierarchy: Array.isArray(x.locationHierarchy) ? x.locationHierarchy : [],
    albums: x.albums || [],
    ...(x.rating != null ? { rating: x.rating } : {}),
    ...(x.isResident != null ? { isResident: x.isResident } : {}),
    ...(x.residentArea ? { residentArea: x.residentArea } : {}),
    ...(x.tripPlan ? { tripPlan: x.tripPlan } : {}),
    ...(x.locationBackfill ? { locationBackfill: x.locationBackfill } : {}),
  };
}
