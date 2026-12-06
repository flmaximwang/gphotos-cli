/**
 * lib/tz.mjs — Offline location-to-IANA timezone lookup & DST-aware offset resolver.
 *
 * Uses macOS system tzdb (/usr/share/zoneinfo/zone.tab & iso3166.tab) plus Node's
 * built-in ICU Intl.DateTimeFormat — zero external npm or Python dependencies.
 */

import fs from "node:fs";

const pad2 = n => String(n).padStart(2, "0");

// ---------------------------------------------------------------------------
// Basic offset formatting & parsing
// ---------------------------------------------------------------------------

export function formatTzOffset(ms) {
  if (ms == null || !Number.isFinite(ms)) return null;
  const sign = ms < 0 ? "-" : "+";
  const absMin = Math.round(Math.abs(ms) / 60000);
  const h = Math.floor(absMin / 60);
  const m = absMin % 60;
  return `GMT${sign}${pad2(h)}:${pad2(m)}`;
}

export function formatExifOffset(ms) {
  if (ms == null || !Number.isFinite(ms)) return null;
  const sign = ms < 0 ? "-" : "+";
  const absMin = Math.round(Math.abs(ms) / 60000);
  const h = Math.floor(absMin / 60);
  const m = absMin % 60;
  return `${sign}${pad2(h)}:${pad2(m)}`;
}

export function parseFixedTzOffsetMs(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) throw new Error("timezone offset is empty");
  if (s === "Z" || s === "UTC" || s === "GMT") return 0;
  const m = s.match(/^(?:GMT|UTC)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/);
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const hours = Number(m[2]);
  const mins = m[3] ? Number(m[3]) : 0;
  if (hours > 14 || mins >= 60 || (hours === 14 && mins > 0)) {
    throw new Error(`timezone offset out of range: "${raw}"`);
  }
  return sign * (hours * 60 + mins) * 60 * 1000;
}

export function isValidIanaTz(tz) {
  if (!tz || typeof tz !== "string" || !tz.includes("/")) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Return the UTC offset (in milliseconds) of an IANA timezone at a given UTC instant.
 */
export function offsetMsAtInstant(ianaTz, utcMs) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: ianaTz,
    timeZoneName: "longOffset",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(utcMs));
  const tzName = parts.find(p => p.type === "timeZoneName")?.value || "GMT";
  const off = parseFixedTzOffsetMs(tzName);
  if (off == null) {
    throw new Error(`unable to parse Intl offset "${tzName}" for ${ianaTz}`);
  }
  return off;
}

/**
 * Return the UTC offset (in milliseconds) of an IANA timezone at a given local wall clock
 * { year, month, day, hour24, minute }, handling DST transitions via 2-pass convergence.
 */
export function offsetMsAtWallClock(ianaTz, dt) {
  const wallUtcGuess = Date.UTC(
    dt.year,
    (dt.month || 1) - 1,
    dt.day || 1,
    dt.hour24 ?? 12,
    dt.minute ?? 0,
    0
  );
  const off1 = offsetMsAtInstant(ianaTz, wallUtcGuess);
  const off2 = offsetMsAtInstant(ianaTz, wallUtcGuess - off1);
  return off2;
}

/**
 * Parse a user-provided --tz specification:
 *  - "auto" / "location" -> { mode: "auto" }
 *  - "keep" / "preserve" -> { mode: "keep" }
 *  - Fixed offset (+08:00, GMT-07:00, UTC, Z) -> { mode: "fixed", offsetMs }
 *  - IANA timezone (Asia/Shanghai, America/Los_Angeles) -> { mode: "iana", ianaTz }
 */
export function parseTzSpec(raw) {
  const s = String(raw || "").trim();
  if (!s) throw new Error("timezone value is empty");
  const lower = s.toLowerCase();
  if (lower === "auto" || lower === "location" || lower === "local-place") {
    return { mode: "auto" };
  }
  if (lower === "keep" || lower === "preserve" || lower === "existing") {
    return { mode: "keep" };
  }
  const fixed = parseFixedTzOffsetMs(s);
  if (fixed != null) {
    return { mode: "fixed", offsetMs: fixed };
  }
  if (isValidIanaTz(s)) {
    return { mode: "iana", ianaTz: s };
  }
  throw new Error(
    `invalid timezone "${raw}" (expected e.g. +08:00, GMT-07:00, UTC, Asia/Shanghai, auto, or keep)`
  );
}

// ---------------------------------------------------------------------------
// System tzdb loader (/usr/share/zoneinfo/zone.tab & iso3166.tab)
// ---------------------------------------------------------------------------

let _tzDbCache = null;

function parseIso6709Coord(coord) {
  // ±DDMM±DDDMM or ±DDMMSS±DDDMMSS
  const m = coord.match(/^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/);
  if (!m) return null;
  const latSign = m[1] === "-" ? -1 : 1;
  const lat = latSign * (Number(m[2]) + Number(m[3]) / 60 + Number(m[4] || 0) / 3600);
  const lngSign = m[5] === "-" ? -1 : 1;
  const lng = lngSign * (Number(m[6]) + Number(m[7]) / 60 + Number(m[8] || 0) / 3600);
  return { lat, lng };
}

function loadTzDb() {
  if (_tzDbCache) return _tzDbCache;
  const countries = new Map(); // normalized name -> ISO2
  const zonesByCountry = new Map(); // ISO2 -> [{ cc, lat, lng, tz }]
  const allZones = [];

  try {
    const isoText = fs.readFileSync("/usr/share/zoneinfo/iso3166.tab", "utf8");
    for (const line of isoText.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const [cc, name] = line.split("\t");
      if (cc && name) {
        countries.set(name.trim().toLowerCase(), cc.trim().toUpperCase());
      }
    }
  } catch {
    // Non-macOS fallback handled gracefully below
  }

  // Common Google Photos / Chinese / English country aliases
  const aliases = {
    china: "CN",
    "中国": "CN",
    "中华人民共和国": "CN",
    "hong kong": "HK",
    "香港": "HK",
    macau: "MO",
    macao: "MO",
    "澳门": "MO",
    taiwan: "TW",
    "台湾": "TW",
    japan: "JP",
    "日本": "JP",
    "south korea": "KR",
    "republic of korea": "KR",
    korea: "KR",
    "韩国": "KR",
    "united states": "US",
    usa: "US",
    "united states of america": "US",
    "美国": "US",
    "united kingdom": "GB",
    uk: "GB",
    "英国": "GB",
    canada: "CA",
    "加拿大": "CA",
    australia: "AU",
    "澳大利亚": "AU",
    "new zealand": "NZ",
    "新西兰": "NZ",
    singapore: "SG",
    "新加坡": "SG",
    thailand: "TH",
    "泰国": "TH",
    malaysia: "MY",
    "马来西亚": "MY",
    vietnam: "VN",
    "viet nam": "VN",
    "越南": "VN",
    indonesia: "ID",
    "印度尼西亚": "ID",
    philippines: "PH",
    "菲律宾": "PH",
    india: "IN",
    "印度": "IN",
    france: "FR",
    "法国": "FR",
    germany: "DE",
    "德国": "DE",
    italy: "IT",
    "意大利": "IT",
    spain: "ES",
    "西班牙": "ES",
    switzerland: "CH",
    "瑞士": "CH",
    netherlands: "NL",
    "荷兰": "NL",
    russia: "RU",
    "russian federation": "RU",
    "俄罗斯": "RU",
    brazil: "BR",
    "巴西": "BR",
    mexico: "MX",
    "墨西哥": "MX",
    turkey: "TR",
    "türkiye": "TR",
    "土耳其": "TR",
    "united arab emirates": "AE",
    uae: "AE",
    "阿联酋": "AE",
  };
  for (const [k, v] of Object.entries(aliases)) countries.set(k, v);

  for (const tabPath of ["/usr/share/zoneinfo/zone.tab", "/usr/share/zoneinfo/zone1970.tab"]) {
    if (!fs.existsSync(tabPath)) continue;
    const text = fs.readFileSync(tabPath, "utf8");
    for (const line of text.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const ccs = parts[0].trim().split(",");
      const pos = parseIso6709Coord(parts[1].trim());
      const tz = parts[2].trim();
      if (!pos || !isValidIanaTz(tz)) continue;
      const entry = { cc: ccs[0], lat: pos.lat, lng: pos.lng, tz };
      allZones.push(entry);
      for (const cc of ccs) {
        if (!zonesByCountry.has(cc)) zonesByCountry.set(cc, []);
        zonesByCountry.get(cc).push(entry);
      }
    }
    break;
  }

  _tzDbCache = { countries, zonesByCountry, allZones };
  return _tzDbCache;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Country-level deterministic overrides where official civil time is unified
const COUNTRY_SINGLE_TZ_OVERRIDE = {
  CN: "Asia/Shanghai", // All of mainland China observes UTC+08:00 (Beijing Time)
  HK: "Asia/Hong_Kong",
  MO: "Asia/Macau",
  TW: "Asia/Taipei",
  JP: "Asia/Tokyo",
  KR: "Asia/Seoul",
  SG: "Asia/Singapore",
  MY: "Asia/Kuala_Lumpur",
  TH: "Asia/Bangkok",
  VN: "Asia/Ho_Chi_Minh",
  PH: "Asia/Manila",
  IN: "Asia/Kolkata",
  GB: "Europe/London",
  FR: "Europe/Paris",
  DE: "Europe/Berlin",
  IT: "Europe/Rome",
  CH: "Europe/Zurich",
  NL: "Europe/Amsterdam",
  AE: "Asia/Dubai",
  TR: "Europe/Istanbul",
};

// Multi-timezone state/province hints (Google Photos hierarchy text -> IANA)
const REGION_TZ_HINTS = {
  // United States
  california: "America/Los_Angeles",
  washington: "America/Los_Angeles",
  oregon: "America/Los_Angeles",
  nevada: "America/Los_Angeles",
  arizona: "America/Phoenix",
  colorado: "America/Denver",
  utah: "America/Denver",
  "new mexico": "America/Denver",
  montana: "America/Denver",
  wyoming: "America/Denver",
  texas: "America/Chicago",
  illinois: "America/Chicago",
  minnesota: "America/Chicago",
  wisconsin: "America/Chicago",
  missouri: "America/Chicago",
  louisiana: "America/Chicago",
  "new york": "America/New_York",
  massachusetts: "America/New_York",
  "new jersey": "America/New_York",
  pennsylvania: "America/New_York",
  virginia: "America/New_York",
  maryland: "America/New_York",
  "district of columbia": "America/New_York",
  "north carolina": "America/New_York",
  georgia: "America/New_York",
  florida: "America/New_York",
  ohio: "America/New_York",
  michigan: "America/New_York",
  hawaii: "Pacific/Honolulu",
  alaska: "America/Anchorage",
  // Canada
  "british columbia": "America/Vancouver",
  alberta: "America/Edmonton",
  ontario: "America/Toronto",
  quebec: "America/Toronto",
  // Australia
  "new south wales": "Australia/Sydney",
  victoria: "Australia/Melbourne",
  queensland: "Australia/Brisbane",
  "western australia": "Australia/Perth",
  "south australia": "Australia/Adelaide",
};

function detectCountryCode(hierarchy, countriesMap) {
  if (!Array.isArray(hierarchy) || !hierarchy.length) return null;
  // Google Photos orders d[13][2] from most specific (POI) to least specific (Country).
  for (let i = hierarchy.length - 1; i >= 0; i--) {
    const raw = String(hierarchy[i] || "").trim().toLowerCase();
    if (!raw) continue;
    if (countriesMap.has(raw)) return countriesMap.get(raw);
    // Check comma-separated segments (e.g., "Taizhou, Zhejiang, China")
    const segs = raw.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    for (let j = segs.length - 1; j >= 0; j--) {
      if (countriesMap.has(segs[j])) return countriesMap.get(segs[j]);
    }
  }
  return null;
}

/**
 * Resolve the IANA timezone for a photo's location.
 *
 * Accepts `{ lat, lng, locationHierarchy, locationName }`.
 * Returns `{ ianaTz, offsetMs, source, countryCode }` or `null` if no location is known.
 */
export function resolveLocationTimezone(
  { lat = null, lng = null, locationHierarchy = null, locationName = null } = {},
  targetWallClock = null
) {
  const hasCoords =
    typeof lat === "number" &&
    Number.isFinite(lat) &&
    typeof lng === "number" &&
    Number.isFinite(lng) &&
    !(lat === 0 && lng === 0);

  const hierarchy = Array.isArray(locationHierarchy)
    ? [...locationHierarchy]
    : [];
  if (locationName && !hierarchy.includes(locationName)) {
    hierarchy.unshift(locationName);
  }

  if (!hasCoords && !hierarchy.length) return null;

  const { countries, zonesByCountry, allZones } = loadTzDb();
  const cc = detectCountryCode(hierarchy, countries);

  let ianaTz = null;
  let source = null;

  // 1. Unified single-timezone country override
  if (cc && COUNTRY_SINGLE_TZ_OVERRIDE[cc]) {
    ianaTz = COUNTRY_SINGLE_TZ_OVERRIDE[cc];
    source = `country:${cc}`;
  }

  // 2. Single-zone country in zone.tab
  if (!ianaTz && cc) {
    const cz = zonesByCountry.get(cc) || [];
    if (cz.length === 1) {
      ianaTz = cz[0].tz;
      source = `country_single:${cc}`;
    }
  }

  // 3. State/province hint for multi-timezone countries (US/CA/AU)
  if (!ianaTz && hierarchy.length) {
    for (const item of hierarchy) {
      const segs = String(item || "")
        .toLowerCase()
        .split(/[,，]/)
        .map(s => s.trim());
      for (const seg of segs) {
        if (REGION_TZ_HINTS[seg]) {
          // Guard "Georgia" country vs US state
          if (seg === "georgia" && cc && cc !== "US") continue;
          ianaTz = REGION_TZ_HINTS[seg];
          source = `region:${seg}`;
          break;
        }
      }
      if (ianaTz) break;
    }
  }

  // 4. Nearest zone in zone.tab (filtered by country if known, else global)
  if (!ianaTz && hasCoords && allZones.length) {
    const pool = cc && zonesByCountry.get(cc)?.length ? zonesByCountry.get(cc) : allZones;
    let best = null;
    let bestDist = Infinity;
    for (const z of pool) {
      const d = haversineKm(lat, lng, z.lat, z.lng);
      if (d < bestDist) {
        bestDist = d;
        best = z;
      }
    }
    if (best) {
      // Mainland China official civil time is always Asia/Shanghai (UTC+08:00)
      if (best.cc === "CN" || best.tz === "Asia/Urumqi") {
        ianaTz = "Asia/Shanghai";
        source = `nearest_cn(${best.tz})`;
      } else {
        ianaTz = best.tz;
        source = cc ? `nearest_${cc}(${Math.round(bestDist)}km)` : `nearest_coord(${Math.round(bestDist)}km)`;
      }
    }
  }

  // 5. Pure longitude fallback if tzdb is missing
  if (!ianaTz && hasCoords) {
    const approxHours = Math.max(-12, Math.min(14, Math.round(lng / 15)));
    return {
      ianaTz: null,
      offsetMs: approxHours * 3600 * 1000,
      source: "longitude_fallback",
      countryCode: cc,
    };
  }

  if (!ianaTz) return null;

  const offsetMs = targetWallClock
    ? offsetMsAtWallClock(ianaTz, targetWallClock)
    : offsetMsAtInstant(ianaTz, Date.now());

  return {
    ianaTz,
    offsetMs,
    source,
    countryCode: cc,
  };
}
