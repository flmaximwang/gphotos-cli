import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_BACKFILL_MAX_HOURS,
  DEFAULT_DAILY_PREFIX,
  DEFAULT_RESIDENT_AREAS,
  DEFAULT_TIMELESS_ALBUM,
  meters,
  readJson,
} from "./config.mjs";

const DEFAULT_TZ_OFFSET_MS = 8 * 3600 * 1000;

/**
 * Common English -> concise Chinese place-name suggestions for Google Photos fDcn4b locationName.
 * Always keeps rawLocationName so callers/agents can refine landmark-level names when appropriate.
 */
const PLACE_ZH_MAP = {
  shanghai: "上海",
  beijing: "北京",
  guangzhou: "广州",
  shenzhen: "深圳",
  foshan: "佛山",
  zhuhai: "珠海",
  macau: "澳门",
  macao: "澳门",
  "hong kong": "香港",
  hangzhou: "杭州",
  suzhou: "苏州",
  nanjing: "南京",
  ningbo: "宁波",
  taizhou: "台州",
  wenzhou: "温州",
  shaoxing: "绍兴",
  huzhou: "湖州",
  anji: "安吉",
  jiaxing: "嘉兴",
  wuxi: "无锡",
  changzhou: "常州",
  nantong: "南通",
  yangzhou: "扬州",
  xiamen: "厦门",
  fuzhou: "福州",
  qingdao: "青岛",
  chengdu: "成都",
  chongqing: "重庆",
  wuhan: "武汉",
  changsha: "长沙",
  "xi'an": "西安",
  xian: "西安",
  tianjin: "天津",
  kunming: "昆明",
  sanya: "三亚",
  haikou: "海口",
  guilin: "桂林",
  huangshan: "黄山",
  harbin: "哈尔滨",
  shenyang: "沈阳",
  dalian: "大连",
  tokyo: "东京",
  osaka: "大阪",
  kyoto: "京都",
  seoul: "首尔",
  singapore: "新加坡",
  bangkok: "曼谷",
  london: "伦敦",
  paris: "巴黎",
  rome: "罗马",
  venice: "威尼斯",
  florence: "佛罗伦萨",
};

/**
 * Ray-casting point-in-polygon check. Polygon vertices are [lat, lng].
 */
export function pointInPolygon(lat, lng, polygon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Array.isArray(polygon) || polygon.length < 3) {
    return false;
  }
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const yi = polygon[i][0];
    const xi = polygon[i][1];
    const yj = polygon[j][0];
    const xj = polygon[j][1];
    const intersect =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Resolve effective coordinates and location string from a photo metadata object.
 */
export function extractPhotoLocation(item) {
  const lat = Number.isFinite(item?.lat)
    ? item.lat
    : Number.isFinite(item?.locationLat)
      ? item.locationLat
      : null;
  const lng = Number.isFinite(item?.lng)
    ? item.lng
    : Number.isFinite(item?.locationLng)
      ? item.locationLng
      : null;
  const locationName =
    typeof item?.locationName === "string" && item.locationName.trim()
      ? item.locationName.trim()
      : null;
  const locationHierarchy = Array.isArray(item?.locationHierarchy)
    ? item.locationHierarchy.filter(Boolean)
    : locationName
      ? [locationName]
      : [];
  const hasLocation = (lat != null && lng != null) || Boolean(locationName);
  return { lat, lng, locationName, locationHierarchy, hasLocation };
}

/**
 * Match a photo location against configured resident areas (常驻地).
 * Supports polygon, bbox [minLat, minLng, maxLat, maxLng], circle { lat, lng, radiusMeters }, and keywords.
 */
export function matchResidentArea(loc, residentAreas = DEFAULT_RESIDENT_AREAS) {
  if (!loc || !loc.hasLocation) return { isResident: null, areaName: null, matchedBy: null };
  const textParts = [loc.locationName, ...(loc.locationHierarchy || [])]
    .filter(Boolean)
    .join(" | ")
    .toLowerCase();

  for (const rawArea of residentAreas || []) {
    const area =
      typeof rawArea === "string"
        ? DEFAULT_RESIDENT_AREAS.find(d => d.name === rawArea) || {
            name: rawArea,
            keywords: [rawArea],
          }
        : rawArea;
    if (!area || !area.name) continue;

    if (loc.lat != null && loc.lng != null) {
      if (Array.isArray(area.polygon) && area.polygon.length >= 3) {
        if (pointInPolygon(loc.lat, loc.lng, area.polygon)) {
          return { isResident: true, areaName: area.name, matchedBy: "polygon" };
        }
      }
      if (Array.isArray(area.bbox) && area.bbox.length === 4) {
        const [minLat, minLng, maxLat, maxLng] = area.bbox;
        if (loc.lat >= minLat && loc.lat <= maxLat && loc.lng >= minLng && loc.lng <= maxLng) {
          return { isResident: true, areaName: area.name, matchedBy: "bbox" };
        }
      }
      if (
        Number.isFinite(area.lat) &&
        Number.isFinite(area.lng) &&
        Number.isFinite(area.radiusMeters)
      ) {
        if (meters(loc.lat, loc.lng, area.lat, area.lng) <= area.radiusMeters) {
          return { isResident: true, areaName: area.name, matchedBy: "radius" };
        }
      }
    }

    const keywords = Array.isArray(area.keywords) && area.keywords.length
      ? area.keywords
      : [area.name];
    for (const kw of keywords) {
      const k = String(kw || "").trim().toLowerCase();
      if (k && textParts.includes(k)) {
        return { isResident: true, areaName: area.name, matchedBy: "keyword" };
      }
    }
  }

  return { isResident: false, areaName: null, matchedBy: null };
}

/**
 * Format a timestamp (epoch ms) into `yyyy.mm.dd` using the photo's timezone offset (default CST +08:00).
 */
export function formatLocalDateDot(ts, tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  if (!Number.isFinite(ts)) return null;
  const off = Number.isFinite(tzOffsetMs) ? tzOffsetMs : DEFAULT_TZ_OFFSET_MS;
  const d = new Date(ts + off);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}.${m}.${day}`;
}

/**
 * Normalize a Google Photos locationName (e.g. "Foshan, Guangdong Province") into a stable place key
 * and concise Chinese/display label.
 */
export function normalizePlace(locationName, locationHierarchy = []) {
  const raw = String(locationName || locationHierarchy?.[0] || "").trim();
  if (!raw) return { placeKey: null, placeLabel: null, rawPlace: null };
  const head = raw.split(",")[0].trim();
  const cleaned = head
    .replace(/\b(City|District|County|Province|Prefecture|Municipality|SAR)\b/gi, "")
    .trim() || head;
  const low = cleaned.toLowerCase();
  const zh = PLACE_ZH_MAP[low] || cleaned;
  return {
    placeKey: `place:${zh.toLowerCase()}`,
    placeLabel: zh,
    rawPlace: raw,
  };
}

/**
 * Plan GPS/location backfill for photos without location using the nearest-in-time GPS photo
 * within `maxHours` (default 8h).
 *
 * @param {Array} targetItems - Photos to evaluate (e.g. within scan window)
 * @param {Array} anchorItems - All photos available as GPS anchors (e.g. scan window + extra 8h buffer)
 */
export function planLocationBackfill(
  targetItems,
  anchorItems = targetItems,
  { maxHours = DEFAULT_BACKFILL_MAX_HOURS, forceLocation = false } = {}
) {
  const maxDeltaMs = Math.max(0, Number(maxHours) || DEFAULT_BACKFILL_MAX_HOURS) * 3600 * 1000;
  const gpsAnchors = (anchorItems || [])
    .filter(x => x && !x.err && Number.isFinite(x.ts))
    .map(x => ({ item: x, loc: extractPhotoLocation(x) }))
    .filter(x => x.loc.hasLocation);

  const byKey = new Map();
  for (const item of targetItems || []) {
    if (!item || item.err) continue;
    const ownLoc = extractPhotoLocation(item);
    if (ownLoc.hasLocation && !forceLocation) continue;

    if (!Number.isFinite(item.ts) || gpsAnchors.length === 0) {
      byKey.set(item.key, {
        status: "no_nearby_gps",
        maxHours,
        sourceKey: null,
        sourceName: null,
        deltaMinutes: null,
        inferredLocationName: null,
        inferredLat: null,
        inferredLng: null,
      });
      continue;
    }

    let best = null;
    let bestDelta = Infinity;
    for (const cand of gpsAnchors) {
      if (cand.item.key === item.key) continue;
      const delta = Math.abs(item.ts - cand.item.ts);
      if (delta <= maxDeltaMs && delta < bestDelta) {
        bestDelta = delta;
        best = cand;
      }
    }

    if (!best) {
      byKey.set(item.key, {
        status: "no_nearby_gps",
        maxHours,
        sourceKey: null,
        sourceName: null,
        deltaMinutes: null,
        inferredLocationName: null,
        inferredLat: null,
        inferredLng: null,
      });
    } else {
      byKey.set(item.key, {
        status: "backfill",
        maxHours,
        sourceKey: best.item.key,
        sourceName: best.item.name || null,
        deltaMinutes: Math.round(bestDelta / 60000),
        inferredLocationName: best.loc.locationName,
        inferredHierarchy: best.loc.locationHierarchy,
        inferredLat: best.loc.lat,
        inferredLng: best.loc.lng,
      });
    }
  }
  return byKey;
}

/**
 * Parse `<place>-yyyy.mm.dd` album titles (including `日常-yyyy.mm.dd`).
 */
export function parseDatedTripAlbumTitle(title) {
  const m = String(title || "").trim().match(/^(.+?)-(\d{4}\.\d{2}\.\d{2})$/);
  if (!m) return null;
  return { placeLabel: m[1], startDate: m[2], title: m[0] };
}

/**
 * Seed initial ongoing stay from persisted trip state or the latest matching album on Google Photos.
 */
export function inferInitialStay(existingAlbums = [], tripState = null, { dailyPrefix = DEFAULT_DAILY_PREFIX } = {}) {
  if (tripState && tripState.albumTitle && tripState.startDate && tripState.placeKey) {
    return {
      isResident: Boolean(tripState.isResident),
      placeKey: String(tripState.placeKey),
      placeLabel: String(tripState.placeLabel || dailyPrefix),
      startDate: String(tripState.startDate),
      albumTitle: String(tripState.albumTitle),
      source: "trip_state",
    };
  }
  // Fallback: inspect existing `<place>-yyyy.mm.dd` albums sorted by date descending
  const parsed = (existingAlbums || [])
    .map(a => parseDatedTripAlbumTitle(a?.title))
    .filter(Boolean)
    .sort((a, b) => b.startDate.localeCompare(a.startDate));
  if (!parsed.length) return null;
  const latest = parsed[0];
  const isRes = latest.placeLabel === dailyPrefix;
  return {
    isResident: isRes,
    placeKey: isRes ? "__RESIDENT__" : `place:${latest.placeLabel.toLowerCase()}`,
    placeLabel: latest.placeLabel,
    startDate: latest.startDate,
    albumTitle: latest.title,
    source: "latest_existing_album",
  };
}

/**
 * Compute Dimension 1 (Trip / Daily / Timeless) album assignments for photos in chronological order.
 *
 * Rules:
 *  - Resident area (常驻地) -> `日常-<first_arrival_date>`
 *  - Non-resident area -> `<地点>-<first_arrival_date>`
 *  - Continuity: as long as location has not changed, keep putting into the SAME album
 *    (even across multiple days).
 *  - No location AND no GPS anchor within 8h -> `随时随地-留念` (does NOT break currentStay).
 */
export function planTripAssignments(
  items,
  existingAlbums = [],
  {
    residentAreas = DEFAULT_RESIDENT_AREAS,
    tripState = null,
    backfillByKey = new Map(),
    dailyPrefix = DEFAULT_DAILY_PREFIX,
    timelessAlbum = DEFAULT_TIMELESS_ALBUM,
  } = {}
) {
  const existingTitles = new Set((existingAlbums || []).map(a => a?.title).filter(Boolean));
  const sorted = [...(items || [])]
    .filter(x => x && !x.err)
    .sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.key).localeCompare(String(b.key)));

  let currentStay = inferInitialStay(existingAlbums, tripState, { dailyPrefix });
  const assignments = new Map();

  for (const item of sorted) {
    let effLoc = extractPhotoLocation(item);
    let locationSource = effLoc.hasLocation ? "own" : "none";
    const bf = backfillByKey.get(item.key);
    if (!effLoc.hasLocation && bf && bf.status === "backfill") {
      effLoc = {
        lat: bf.inferredLat,
        lng: bf.inferredLng,
        locationName: bf.inferredLocationName,
        locationHierarchy: bf.inferredHierarchy || (bf.inferredLocationName ? [bf.inferredLocationName] : []),
        hasLocation: true,
      };
      locationSource = "backfill_8h";
    }

    if (!effLoc.hasLocation) {
      assignments.set(item.key, {
        album: timelessAlbum,
        kind: "timeless",
        locationSource: "none",
        isResident: null,
        residentArea: null,
        placeLabel: null,
        rawPlace: null,
        startDate: null,
        albumExists: existingTitles.has(timelessAlbum),
        reason: "no_location_within_8h",
      });
      continue;
    }

    const res = matchResidentArea(effLoc, residentAreas);
    const photoDate = formatLocalDateDot(item.ts, item.tzOffsetMs);
    let placeKey;
    let placeLabel;
    let rawPlace = effLoc.locationName;

    if (res.isResident) {
      placeKey = "__RESIDENT__";
      placeLabel = dailyPrefix;
    } else {
      const norm = normalizePlace(effLoc.locationName, effLoc.locationHierarchy);
      if (!norm.placeKey) {
        // Coordinates exist but reverse-geocoded locationName is missing
        placeKey = `coord:${effLoc.lat.toFixed(2)},${effLoc.lng.toFixed(2)}`;
        placeLabel = "外出";
      } else {
        placeKey = norm.placeKey;
        placeLabel = norm.placeLabel;
        rawPlace = norm.rawPlace;
      }
    }

    if (currentStay && currentStay.placeKey === placeKey) {
      // Same ongoing stay -> reuse first arrival album
      assignments.set(item.key, {
        album: currentStay.albumTitle,
        kind: res.isResident ? "daily" : "trip",
        locationSource,
        isResident: Boolean(res.isResident),
        residentArea: res.areaName,
        placeLabel: currentStay.placeLabel,
        rawPlace,
        startDate: currentStay.startDate,
        albumExists: existingTitles.has(currentStay.albumTitle),
        continuedStay: true,
      });
    } else {
      // Location changed -> start a new stay from this photo's date
      const startDate = photoDate || "unknown";
      // Check if an album with same place & startDate already exists
      const albumTitle = `${placeLabel}-${startDate}`;
      currentStay = {
        isResident: Boolean(res.isResident),
        placeKey,
        placeLabel,
        startDate,
        albumTitle,
        source: "computed",
      };
      assignments.set(item.key, {
        album: albumTitle,
        kind: res.isResident ? "daily" : "trip",
        locationSource,
        isResident: Boolean(res.isResident),
        residentArea: res.areaName,
        placeLabel,
        rawPlace,
        startDate,
        albumExists: existingTitles.has(albumTitle),
        continuedStay: false,
      });
    }
  }

  return { assignments, finalStay: currentStay };
}

export function loadTripState(tripStatePath) {
  return readJson(tripStatePath, null);
}

export function saveTripState(tripStatePath, stay) {
  const payload = {
    ...stay,
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = join(
    dirname(tripStatePath),
    `.gphotos_trip_state.${process.pid}.${Date.now()}.tmp`
  );
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  renameSync(tmpPath, tripStatePath);
  return payload;
}
