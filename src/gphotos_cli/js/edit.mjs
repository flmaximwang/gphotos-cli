/**
 * edit.mjs — File-backed Google Photos metadata editor (date/time/timezone & location).
 *
 * All time and location mutations go through the original media file:
 *   download original -> unpack Live Photo / Motion Photo if applicable ->
 *   ExifTool rewrite -> mux & validate Motion Photo if applicable ->
 *   upload -> verify via fDcn4b -> restore albums/description/favorite/archive ->
 *   trash old item (when --replace yes, the default).
 *
 * UI date/time and UI location editors are NEVER used. For item descriptions,
 * use `gphotos describe`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureRpcReady,
  loadFeed,
  scanFeed,
} from "./lib/browser.mjs";
import { AuthHandoffError } from "./lib/session.mjs";
import { downloadOriginal, metaAll } from "./lib/rpc.mjs";
import { labelDate } from "./lib/config.mjs";
import { planLocationBackfill } from "./lib/trip.mjs";
import {
  formatTzOffset,
  offsetMsAtWallClock,
  parseFixedTzOffsetMs,
  parseTzSpec,
  resolveLocationTimezone,
} from "./lib/tz.mjs";
import { readExif, writeExif } from "./lib/exif.mjs";
import { haversineMeters, resolveLocationTarget } from "./lib/geocode.mjs";
import {
  detectEmbeddedMotionPhoto,
  muxMotionPhoto,
  unpackMotionPhoto,
} from "./lib/motionphoto.mjs";
import {
  archivePhotoOnPage,
  editDescriptionOnPage,
  favoritePhotoOnPage,
  inspectPhotoPageStatus,
  openPhotoAndInfo,
  trashPhotoOnPage,
} from "./lib/photo_ui.mjs";
import { uploadFilesOnPage } from "./upload.mjs";
import { ensureAlbumAndAddKeys, verifyInAlbum } from "./lib/album.mjs";

const pad2 = n => String(n).padStart(2, "0");

export { formatTzOffset, parseTzSpec };

export function parseTzOffsetMs(raw) {
  const off = parseFixedTzOffsetMs(raw);
  if (off == null) {
    throw new Error(
      `invalid timezone offset: "${raw}" (expected e.g. +08:00, -05:00, GMT+08:00, UTC)`
    );
  }
  return off;
}

export function parseDateSpec(raw) {
  const s = String(raw || "").trim();
  const m = s.match(
    /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i
  );
  if (!m) {
    throw new Error(
      `invalid --date "${raw}" (expected YYYY-MM-DD, YYYY.MM.DD, YYYY-MM-DD HH:MM, or ISO-8601)`
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`invalid calendar date in --date "${raw}"`);
  }
  let hour24 = null;
  let minute = null;
  let second = null;
  if (m[4] != null) {
    hour24 = Number(m[4]);
    minute = Number(m[5]);
    second = m[6] != null ? Number(m[6]) : 0;
    if (hour24 > 23 || minute > 59 || second > 59) {
      throw new Error(`invalid time in --date "${raw}"`);
    }
  }
  const tzOffsetMs = m[7] ? parseTzOffsetMs(m[7]) : null;
  return { year, month, day, hour24, minute, second, tzOffsetMs };
}

export function parseTimeSpec(raw) {
  const s = String(raw || "").trim();
  const m12 = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)$/i);
  if (m12) {
    let h = Number(m12[1]);
    const minute = Number(m12[2]);
    const second = m12[3] != null ? Number(m12[3]) : 0;
    const ap = m12[4].toUpperCase();
    if (h < 1 || h > 12 || minute > 59 || second > 59) {
      throw new Error(`invalid 12h --time "${raw}"`);
    }
    if (ap === "AM") h = h === 12 ? 0 : h;
    else h = h === 12 ? 12 : h + 12;
    return { hour24: h, minute, second };
  }
  const m24 = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m24) {
    throw new Error(`invalid --time "${raw}" (expected HH:MM or H:MM AM/PM)`);
  }
  const hour24 = Number(m24[1]);
  const minute = Number(m24[2]);
  const second = m24[3] != null ? Number(m24[3]) : 0;
  if (hour24 > 23 || minute > 59 || second > 59) {
    throw new Error(`invalid --time "${raw}"`);
  }
  return { hour24, minute, second };
}

export function parseShiftSpec(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^([+-])(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/i);
  if (!m || (!m[2] && !m[3] && !m[4])) {
    throw new Error(
      `invalid --shift "${raw}" (expected signed d/h/m offset, e.g. +2h, -30m, +1d2h30m)`
    );
  }
  const sign = m[1] === "-" ? -1 : 1;
  const days = Number(m[2] || 0);
  const hours = Number(m[3] || 0);
  const mins = Number(m[4] || 0);
  return sign * (((days * 24 + hours) * 60 + mins) * 60 * 1000);
}

/**
 * Compute target wall-clock date/time (and fixed tzOffsetMs if explicitly supplied).
 */
export function computeTargetDateTime(current, opts = {}) {
  let year = current.year;
  let month = current.month;
  let day = current.day;
  let hour24 = current.hour24;
  let minute = current.minute;
  let second = current.second ?? 0;
  let tzOffsetMs = current.tzOffsetMs;

  if (opts.dateSpec) {
    year = opts.dateSpec.year;
    month = opts.dateSpec.month;
    day = opts.dateSpec.day;
    if (opts.dateSpec.hour24 != null) {
      hour24 = opts.dateSpec.hour24;
      minute = opts.dateSpec.minute;
      second = opts.dateSpec.second ?? 0;
    }
    if (opts.dateSpec.tzOffsetMs != null) {
      tzOffsetMs = opts.dateSpec.tzOffsetMs;
    }
  }
  if (opts.timeSpec) {
    hour24 = opts.timeSpec.hour24;
    minute = opts.timeSpec.minute;
    second = opts.timeSpec.second ?? 0;
  }
  if (opts.tzOffsetMs != null) {
    tzOffsetMs = opts.tzOffsetMs;
  }
  if (opts.shiftMs) {
    const shifted = new Date(
      Date.UTC(year, month - 1, day, hour24, minute, second) + opts.shiftMs
    );
    year = shifted.getUTCFullYear();
    month = shifted.getUTCMonth() + 1;
    day = shifted.getUTCDate();
    hour24 = shifted.getUTCHours();
    minute = shifted.getUTCMinutes();
    second = shifted.getUTCSeconds();
  }

  return { year, month, day, hour24, minute, second, tzOffsetMs };
}

/**
 * Resolve the target timezone offset (defaulting to the photo's location timezone when
 * no explicit --tz or inline --date offset is given).
 */
export function resolveTargetTimezone(dateEdit, locationInfo, targetWallClock, currentTzOffsetMs) {
  const tzSpec = dateEdit?.tzSpec || null;

  if (tzSpec) {
    if (tzSpec.mode === "fixed") {
      return {
        ok: true,
        offsetMs: tzSpec.offsetMs,
        ianaTz: null,
        mode: "explicit_fixed",
        source: "explicit_fixed",
      };
    }
    if (tzSpec.mode === "iana") {
      const offsetMs = offsetMsAtWallClock(tzSpec.ianaTz, targetWallClock);
      return {
        ok: true,
        offsetMs,
        ianaTz: tzSpec.ianaTz,
        mode: "explicit_iana",
        source: `iana:${tzSpec.ianaTz}`,
      };
    }
    if (tzSpec.mode === "keep") {
      return {
        ok: true,
        offsetMs: currentTzOffsetMs,
        ianaTz: null,
        mode: "explicit_keep",
        source: "explicit_keep",
      };
    }
    if (tzSpec.mode === "auto") {
      const locTz = resolveLocationTimezone(locationInfo, targetWallClock);
      if (!locTz) {
        return {
          ok: false,
          code: "NO_LOCATION_FOR_AUTO_TZ",
          error:
            "照片缺少位置信息，无法通过 --tz auto 自动推断所在地时区（请显式指定 --tz 如 +08:00 或 Asia/Shanghai）",
        };
      }
      return {
        ok: true,
        offsetMs: locTz.offsetMs,
        ianaTz: locTz.ianaTz,
        countryCode: locTz.countryCode,
        mode: "explicit_auto",
        source: locTz.source,
      };
    }
  }

  if (dateEdit?.dateSpec?.tzOffsetMs != null) {
    return {
      ok: true,
      offsetMs: dateEdit.dateSpec.tzOffsetMs,
      ianaTz: null,
      mode: "date_inline",
      source: "date_inline",
    };
  }

  const locTz = resolveLocationTimezone(locationInfo, targetWallClock);
  if (locTz) {
    return {
      ok: true,
      offsetMs: locTz.offsetMs,
      ianaTz: locTz.ianaTz,
      countryCode: locTz.countryCode,
      mode: "auto_default",
      source: locTz.source,
    };
  }

  return {
    ok: true,
    offsetMs: currentTzOffsetMs,
    ianaTz: null,
    mode: "fallback_existing_no_location",
    source: "existing_no_location",
  };
}

export function extractLocationInfoFromMeta(meta) {
  if (!meta) return {};
  return {
    lat: meta.lat ?? meta.locationLat ?? null,
    lng: meta.lng ?? meta.locationLng ?? null,
    locationHierarchy: Array.isArray(meta.locationHierarchy) ? meta.locationHierarchy : [],
    locationName: meta.locationName || null,
  };
}

export function hasExistingLocation(meta) {
  if (!meta || typeof meta !== "object") return false;
  if (meta.hasCameraGps) return true;
  if (Number.isFinite(meta.lat) && Number.isFinite(meta.lng)) return true;
  if (Number.isFinite(meta.locationLat) && Number.isFinite(meta.locationLng)) return true;
  if (typeof meta.locationName === "string" && meta.locationName.trim()) return true;
  return false;
}

export function computeBackfillSpan(items, windowHours = 8) {
  const hours =
    Number.isFinite(Number(windowHours)) && Number(windowHours) >= 0 ? Number(windowHours) : 8;
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const item of items || []) {
    const ts = item?.ts;
    if (!Number.isFinite(ts)) continue;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) return null;
  const windowMs = hours * 3600 * 1000;
  return {
    windowHours: hours,
    windowMs,
    minTs,
    maxTs,
    from: minTs - windowMs,
    to: maxTs + windowMs,
    isoFrom: new Date(minTs - windowMs).toISOString(),
    isoTo: new Date(maxTs + windowMs).toISOString(),
  };
}

export function planAutoLocation(
  targets = [],
  anchors = [],
  { windowHours = 8, dryRun = false, forceLocation = false } = {}
) {
  const hours =
    Number.isFinite(Number(windowHours)) && Number(windowHours) >= 0 ? Number(windowHours) : 8;
  const byKey = new Map();
  const results = [];
  const needBackfill = [];

  for (const target of targets || []) {
    if (!target || !target.key) continue;
    if (!forceLocation && hasExistingLocation(target)) {
      const entry = { key: target.key, status: "skipped_has_gps" };
      byKey.set(target.key, entry);
      results.push(entry);
      continue;
    }
    if (!Number.isFinite(target.ts)) {
      const entry = { key: target.key, status: "no_timestamp", windowHours: hours };
      byKey.set(target.key, entry);
      results.push(entry);
      continue;
    }
    needBackfill.push(target);
  }

  const span = computeBackfillSpan(needBackfill, hours);
  const hasUsableAnchor = (anchors || []).some(
    a => a && !a.err && Number.isFinite(a.ts) && hasExistingLocation(a)
  );
  const plan = span
    ? planLocationBackfill(needBackfill, anchors, { maxHours: hours, forceLocation })
    : new Map();

  for (const target of needBackfill) {
    const match = plan.get(target.key);
    if (!match || match.status !== "backfill") {
      const entry = {
        key: target.key,
        status: "no_anchor_within_window",
        windowHours: hours,
        reason: !span
          ? "no_timestamped_targets"
          : hasUsableAnchor
            ? "no_gps_anchor_within_window"
            : "no_gps_anchors_available",
      };
      byKey.set(target.key, entry);
      results.push(entry);
      continue;
    }
    const lat = match.inferredLat;
    const lng = match.inferredLng;
    const query =
      match.inferredLocationName ||
      (Number.isFinite(lat) && Number.isFinite(lng)
        ? `${lat.toFixed(6)},${lng.toFixed(6)}`
        : null);
    const entry = {
      key: target.key,
      status: dryRun ? "would_backfill" : "ready",
      windowHours: hours,
      query,
      anchorKey: match.sourceKey,
      anchorName: match.sourceName || null,
      deltaMinutes: match.deltaMinutes,
      inferredLocationName: match.inferredLocationName || null,
      inferredLat: Number.isFinite(lat) ? lat : null,
      inferredLng: Number.isFinite(lng) ? lng : null,
    };
    byKey.set(target.key, entry);
    results.push(entry);
  }

  const summary = {
    windowHours: hours,
    dryRun: Boolean(dryRun),
    total: results.length,
    skippedHasGps: results.filter(r => r.status === "skipped_has_gps").length,
    noTimestamp: results.filter(r => r.status === "no_timestamp").length,
    noAnchor: results.filter(r => r.status === "no_anchor_within_window").length,
    wouldBackfill: results.filter(r => r.status === "would_backfill").length,
    ready: results.filter(r => r.status === "ready").length,
  };

  return { windowHours: hours, windowMs: hours * 3600 * 1000, span, byKey, results, summary };
}

export async function collectLocationAnchors(page, span, { config, log = console.log } = {}) {
  if (!span) return [];
  await loadFeed(page);
  const tiles = await scanFeed(page, span.from, { maxScan: config?.maxScan ?? 400 });
  const wanted = (tiles || []).filter(t => {
    const d = labelDate(t.label);
    return d != null && d >= span.from && d <= span.to;
  });
  if (!wanted.length) return [];
  const { byKey } = await metaAll(
    page,
    wanted.map(t => t.key),
    { concurrency: config?.concurrency ?? 5, log }
  );
  const anchors = [];
  for (const [key, meta] of byKey) {
    if (hasExistingLocation(meta)) anchors.push({ key, ...meta });
  }
  return anchors;
}

export function wallClockFromRpc(meta) {
  if (!meta || typeof meta.ts !== "number" || !Number.isFinite(meta.ts)) return null;
  const tzOffsetMs = typeof meta.tzOffsetMs === "number" ? meta.tzOffsetMs : 0;
  const d = new Date(meta.ts + tzOffsetMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour24: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    tzOffsetMs: typeof meta.tzOffsetMs === "number" ? meta.tzOffsetMs : null,
  };
}

export function formatWallClock(dt) {
  if (!dt || !Number.isFinite(dt.year)) return null;
  const base = `${dt.year}-${pad2(dt.month)}-${pad2(dt.day)} ${pad2(dt.hour24)}:${pad2(dt.minute)}`;
  const tz = formatTzOffset(dt.tzOffsetMs);
  return tz ? `${base} ${tz}` : base;
}

// ---------------------------------------------------------------------------
// File-backed edit pipeline (static images + Live Photo / Motion Photo)
// ---------------------------------------------------------------------------

const SUPPORTED_IMAGE_FORMATS = new Set(["jpeg", "heic", "png", "webp", "tiff"]);
const VIDEO_FORMATS = new Set(["mov", "mp4"]);

function verifyUploadedLocation(finalMeta, locationPlan) {
  if (!locationPlan || locationPlan.mode === "preserve") return { ok: true };
  if (locationPlan.mode === "clear") {
    const stillHas =
      Boolean(finalMeta?.hasCameraGps) ||
      Number.isFinite(finalMeta?.lat) ||
      Number.isFinite(finalMeta?.locationLat) ||
      Boolean(finalMeta?.locationName);
    return stillHas
      ? { ok: false, reason: "Google Photos still reports location after --clear-location" }
      : { ok: true };
  }
  if (locationPlan.mode === "set") {
    const gotLat = finalMeta?.lat ?? finalMeta?.locationLat ?? null;
    const gotLng = finalMeta?.lng ?? finalMeta?.locationLng ?? null;
    if (!Number.isFinite(gotLat) || !Number.isFinite(gotLng)) {
      return { ok: false, reason: "Google Photos did not parse GPS coordinates on uploaded item" };
    }
    const deltaMeters = Math.round(
      haversineMeters(locationPlan.lat, locationPlan.lng, gotLat, gotLng)
    );
    if (deltaMeters > 500) {
      return {
        ok: false,
        deltaMeters,
        reason: `Google Photos GPS differs by ${deltaMeters}m from target (${locationPlan.lat}, ${locationPlan.lng})`,
      };
    }
    return { ok: true, deltaMeters };
  }
  return { ok: true };
}

async function editFileBackedOnPhoto(
  page,
  key,
  { preMeta, dateEdit, locationPlan, opts, config, dryRun, log }
) {
  const scratchBase = config.thumbDir
    ? path.dirname(config.thumbDir)
    : path.join(os.tmpdir(), "gphotos_edit");
  const workDir = path.join(
    scratchBase,
    `gphotos_exif_${process.pid}_${Date.now().toString(36)}`
  );

  try {
    const statusBefore = await inspectPhotoPageStatus(page);
    const current = wallClockFromRpc(preMeta);
    if (!current) {
      return {
        ok: false,
        code: "META_TS_MISSING",
        error: `无法通过 fDcn4b 读取照片当前时间戳 (${key})`,
      };
    }

    // Location info used for --tz auto / default location timezone resolution
    let effectiveLocationInfo = extractLocationInfoFromMeta(preMeta);
    if (locationPlan.mode === "clear") {
      effectiveLocationInfo = {};
    } else if (locationPlan.mode === "set") {
      effectiveLocationInfo = {
        lat: locationPlan.lat,
        lng: locationPlan.lng,
        locationName: locationPlan.displayName || null,
        locationHierarchy: locationPlan.countryCode ? [locationPlan.countryCode] : [],
      };
    }

    const wallTarget = computeTargetDateTime(current, {
      dateSpec: dateEdit?.dateSpec || null,
      timeSpec: dateEdit?.timeSpec || null,
      shiftMs: dateEdit?.shiftMs || null,
    });
    const tzRes = resolveTargetTimezone(
      dateEdit || {},
      effectiveLocationInfo,
      wallTarget,
      current.tzOffsetMs
    );
    if (!tzRes.ok) {
      return {
        ok: false,
        code: tzRes.code,
        before: formatWallClock(current),
        error: tzRes.error,
      };
    }

    const target = { ...wallTarget, tzOffsetMs: tzRes.offsetMs };
    const expectedEpochMs =
      target.tzOffsetMs != null
        ? Date.UTC(
            target.year,
            target.month - 1,
            target.day,
            target.hour24,
            target.minute,
            target.second || 0
          ) - target.tzOffsetMs
        : null;

    // 1. Download original (preserving Live Photo companion files when ZIP)
    const dl = await downloadOriginal(page, key, {
      destDir: workDir,
      keepCompanions: true,
      fallbackName: preMeta?.name || `${key}.jpg`,
      log,
    });

    const dlFormat = dl.detected?.format || "unknown";

    // Detect standalone video (unsupported) vs Live Photo ZIP vs already-muxed Motion Photo vs static image
    let primaryPath = dl.filePath;
    let companionVideoPath = null;
    let isLivePhotoZip = false;
    let isExistingMotionPhoto = false;

    if (dl.livePhotoUnpacked && Array.isArray(dl.companionFiles) && dl.companionFiles.length > 0) {
      const vidComp = dl.companionFiles.find(c => VIDEO_FORMATS.has(c.detected?.format));
      if (vidComp && SUPPORTED_IMAGE_FORMATS.has(dlFormat)) {
        isLivePhotoZip = true;
        companionVideoPath = vidComp.filePath;
      }
    } else if (VIDEO_FORMATS.has(dlFormat)) {
      return {
        ok: false,
        code: "UNSUPPORTED_MEDIA_TYPE",
        format: dlFormat,
        error:
          "gphotos edit 不支持独立视频文件（视频无 ExifTool 日期/位置回传链路；如需修改说明请使用 gphotos describe）",
      };
    } else if (!SUPPORTED_IMAGE_FORMATS.has(dlFormat)) {
      return {
        ok: false,
        code: "UNSUPPORTED_MEDIA_TYPE",
        format: dlFormat,
        error: `gphotos edit 不支持的媒体格式: ${dlFormat}`,
      };
    } else {
      const mpDetect = detectEmbeddedMotionPhoto(dl.filePath);
      if (mpDetect.isMotionPhoto) {
        const unpacked = unpackMotionPhoto(dl.filePath, path.join(workDir, "unpacked"));
        if (unpacked) {
          isExistingMotionPhoto = true;
          primaryPath = unpacked.primaryPath;
          companionVideoPath = unpacked.videoPath;
        }
      }
    }

    if (companionVideoPath && dlFormat !== "heic" && dlFormat !== "jpeg") {
      return {
        ok: false,
        code: "UNSUPPORTED_MEDIA_TYPE",
        format: dlFormat,
        error: `MotionPhoto 仅支持 HEIC/JPEG 主图，当前主图格式为 ${dlFormat}`,
      };
    }

    const exifBefore = readExif(primaryPath);
    const targetExifDt = `${target.year}:${pad2(target.month)}:${pad2(target.day)} ${pad2(target.hour24)}:${pad2(target.minute)}:${pad2(target.second || 0)}`;

    const exifMatchesDate = exifBefore.dateTimeOriginal === targetExifDt;
    const exifMatchesTz =
      target.tzOffsetMs == null || exifBefore.tzOffsetMs === target.tzOffsetMs;
    const gpMatchesDate =
      expectedEpochMs == null ||
      (preMeta?.ts != null && Math.abs(preMeta.ts - expectedEpochMs) < 60_000);
    const gpMatchesTz =
      target.tzOffsetMs == null || preMeta?.tzOffsetMs === target.tzOffsetMs;

    let locationMatches = true;
    if (locationPlan.mode === "clear") {
      locationMatches = !exifBefore.hasGps && !hasExistingLocation(preMeta);
    } else if (locationPlan.mode === "set") {
      const exifGpsOk =
        exifBefore.hasGps &&
        Number.isFinite(exifBefore.lat) &&
        Number.isFinite(exifBefore.lng) &&
        haversineMeters(exifBefore.lat, exifBefore.lng, locationPlan.lat, locationPlan.lng) <= 50;
      const gpLat = preMeta?.lat ?? preMeta?.locationLat ?? null;
      const gpLng = preMeta?.lng ?? preMeta?.locationLng ?? null;
      const gpGpsOk =
        Number.isFinite(gpLat) &&
        Number.isFinite(gpLng) &&
        haversineMeters(gpLat, gpLng, locationPlan.lat, locationPlan.lng) <= 500;
      locationMatches = exifGpsOk && gpGpsOk;
    }

    const hasDateWork = Boolean(dateEdit) && (!exifMatchesDate || !exifMatchesTz || !gpMatchesDate || !gpMatchesTz);
    const hasLocationWork = !locationMatches;
    const needsRewrite = Boolean(opts.force) || hasDateWork || hasLocationWork;

    // Preserve manual Google Photos location in EXIF on date-only rewrites
    let writeGps = false;
    let removeGps = false;
    let gpsLat = null;
    let gpsLng = null;
    if (locationPlan.mode === "clear") {
      removeGps = true;
    } else if (locationPlan.mode === "set") {
      writeGps = true;
      gpsLat = locationPlan.lat;
      gpsLng = locationPlan.lng;
    } else if (!exifBefore.hasGps) {
      const fallbackLat = preMeta?.lat ?? preMeta?.locationLat ?? null;
      const fallbackLng = preMeta?.lng ?? preMeta?.locationLng ?? null;
      if (Number.isFinite(fallbackLat) && Number.isFinite(fallbackLng)) {
        writeGps = true;
        gpsLat = fallbackLat;
        gpsLng = fallbackLng;
      }
    }

    const replaceOld = opts.replace !== false && !opts.keepOld;

    const preservePlan = {
      albums: preMeta?.albums || [],
      archived: statusBefore.archived,
      favorited: statusBefore.favorited,
      description: preMeta?.description || "",
      locationMode: locationPlan.mode,
      targetCoords: writeGps ? { lat: gpsLat, lng: gpsLng } : null,
      livePhotoToMotion: isLivePhotoZip || isExistingMotionPhoto,
      replaceOld,
    };

    if (!needsRewrite) {
      return {
        ok: true,
        changed: false,
        mode: "file_backed_edit",
        before: formatWallClock(current),
        target: formatWallClock(target),
        tzResolution: tzRes,
        exifBefore,
        livePhotoToMotion: isLivePhotoZip || isExistingMotionPhoto,
        note: "原图 EXIF 与 Google Photos 时间/时区/位置均已一致（如需强制重传请加 --force）",
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        mode: "file_backed_edit",
        before: formatWallClock(current),
        target: formatWallClock(target),
        tzResolution: tzRes,
        locationPlan,
        download: {
          filename: dl.filename,
          size: dl.size,
          format: dlFormat,
          renamedExt: dl.renamedExt,
          livePhotoUnpacked: Boolean(dl.livePhotoUnpacked),
          companionVideo: companionVideoPath ? path.basename(companionVideoPath) : null,
        },
        exifBefore,
        mismatch: {
          exifMatchesDate,
          exifMatchesTz,
          gpMatchesDate,
          gpMatchesTz,
          locationMatches,
        },
        preservePlan,
      };
    }

    // 2. Rewrite EXIF on the standalone primary image BEFORE any MotionPhoto muxing
    const shouldWriteDate = Boolean(dateEdit) || !exifBefore.parsedDateTime;
    const exifWriteRes = writeExif(primaryPath, {
      year: shouldWriteDate ? target.year : null,
      month: shouldWriteDate ? target.month : null,
      day: shouldWriteDate ? target.day : null,
      hour24: shouldWriteDate ? target.hour24 : null,
      minute: shouldWriteDate ? target.minute : null,
      second: shouldWriteDate ? target.second || 0 : 0,
      tzOffsetMs: shouldWriteDate ? target.tzOffsetMs : null,
      writeGps,
      removeGps,
      lat: gpsLat,
      lng: gpsLng,
    });
    const exifAfter = readExif(primaryPath);
    log(
      `已重写 EXIF: DateTimeOriginal=${exifAfter.dateTimeOriginal}, OffsetTimeOriginal=${exifAfter.offsetTimeOriginal}, hasGps=${exifAfter.hasGps}`
    );

    if (
      shouldWriteDate &&
      (exifAfter.dateTimeOriginal !== targetExifDt ||
        (target.tzOffsetMs != null && exifAfter.tzOffsetMs !== target.tzOffsetMs))
    ) {
      return {
        ok: false,
        code: "EXIF_WRITE_VERIFY_FAILED",
        exifBefore,
        exifAfter,
        exifWriteRes,
        error: "exiftool 日期/时区写入回读校验不一致，已中止上传（原图未受影响）",
      };
    }
    if (removeGps && exifAfter.hasGps) {
      return {
        ok: false,
        code: "EXIF_WRITE_VERIFY_FAILED",
        exifBefore,
        exifAfter,
        exifWriteRes,
        error: "exiftool 清除 GPS 后仍检测到 GPS 标签，已中止上传（原图未受影响）",
      };
    }
    if (
      writeGps &&
      (!exifAfter.hasGps ||
        !Number.isFinite(exifAfter.lat) ||
        !Number.isFinite(exifAfter.lng) ||
        haversineMeters(exifAfter.lat, exifAfter.lng, gpsLat, gpsLng) > 20)
    ) {
      return {
        ok: false,
        code: "EXIF_WRITE_VERIFY_FAILED",
        exifBefore,
        exifAfter,
        exifWriteRes,
        error: "exiftool GPS 写入回读校验不一致，已中止上传（原图未受影响）",
      };
    }

    // 3. Mux Live Photo / Motion Photo AFTER ExifTool rewrite & validate container
    let uploadPath = primaryPath;
    let motionMuxInfo = null;
    if (companionVideoPath) {
      const parsedOrig = path.parse(dl.filename);
      const outExt = dlFormat === "jpeg" ? ".jpg" : ".heic";
      const muxedPath = path.join(workDir, `${parsedOrig.name}_motion${outExt}`);
      motionMuxInfo = muxMotionPhoto({
        primaryPath,
        videoPath: companionVideoPath,
        outputPath: muxedPath,
        log,
      });
      uploadPath = muxedPath;
    }

    // 4. Upload modified file to Google Photos
    const up = await uploadFilesOnPage(page, [uploadPath], { log });
    if (up.newKeys.length !== 1) {
      return {
        ok: false,
        code: up.skippedLikely ? "UPLOAD_SKIPPED_DUPLICATE" : "UPLOAD_NEW_KEY_NOT_FOUND",
        uploadStatus: up.uploadStatus,
        toastText: up.toastText,
        newKeys: up.newKeys,
        error: `上传后未捕获到唯一新照片 mediaKey（got ${up.newKeys.length}），旧照片未被删除`,
      };
    }

    const newKey = up.newKeys[0];
    const newMeta = up.metas[0] || null;
    log(`新照片已上传: ${newKey} (name=${newMeta?.name}, ts=${newMeta?.ts}, tz=${newMeta?.tzOffsetMs})`);

    // 5. Verify uploaded date/tz & location strictly via fDcn4b (NO UI repairs)
    const uploadDateOk =
      !shouldWriteDate ||
      expectedEpochMs == null ||
      (newMeta?.ts != null && Math.abs(newMeta.ts - expectedEpochMs) < 60_000);
    const uploadTzOk =
      !shouldWriteDate || target.tzOffsetMs == null || newMeta?.tzOffsetMs === target.tzOffsetMs;
    const uploadLocCheck = verifyUploadedLocation(newMeta, locationPlan);

    // 6. Preserve existing description (only when preMeta had one; EXIF cannot carry GP Description),
    //    plus favorite, albums, and archived state.
    let descRestore = null;
    let favoriteRestored = false;
    const preDesc = preMeta?.description || "";
    const needRestoreDesc = Boolean(preDesc) && preDesc !== (newMeta?.description || "");

    if (needRestoreDesc || statusBefore.favorited) {
      await openPhotoAndInfo(page, newKey, log);
      if (needRestoreDesc) {
        descRestore = await editDescriptionOnPage(
          page,
          { clear: false, text: preDesc, append: false },
          { dryRun: false, log }
        );
      }
      if (statusBefore.favorited) {
        favoriteRestored = await favoritePhotoOnPage(page, log);
      }
    }

    const albumRestores = [];
    for (const alb of preMeta?.albums || []) {
      try {
        const addRes = await ensureAlbumAndAddKeys(page, alb, [newKey], {
          createIfMissing: true,
          log,
        });
        const ver = await verifyInAlbum(page, [newKey], alb, {
          concurrency: config.concurrency,
          log,
        });
        albumRestores.push({
          album: alb,
          albumKey: addRes.albumKey,
          created: addRes.created,
          picked: addRes.albumTitle,
          ok: ver.confirmed.includes(newKey),
        });
      } catch (e) {
        albumRestores.push({ album: alb, ok: false, error: String(e.message || e) });
      }
    }

    let archiveRestore = null;
    if (statusBefore.archived) {
      archiveRestore = await archivePhotoOnPage(page, newKey, log);
    }

    // 7. Final fDcn4b verification on newKey
    await page.waitForTimeout(800);
    const finalRpc = await metaAll(page, [newKey], { concurrency: 1, retries: 2, log });
    const finalMeta = finalRpc.byKey.get(newKey) || null;

    const finalTsOk =
      !shouldWriteDate ||
      expectedEpochMs == null ||
      (finalMeta?.ts != null && Math.abs(finalMeta.ts - expectedEpochMs) < 60_000);
    const finalTzOk =
      !shouldWriteDate || target.tzOffsetMs == null || finalMeta?.tzOffsetMs === target.tzOffsetMs;
    const finalLocCheck = verifyUploadedLocation(finalMeta, locationPlan);
    const finalLocOk = finalLocCheck.ok;
    const finalAlbumsOk = albumRestores.every(a => a.ok);
    const finalDescOk = !descRestore || descRestore.ok;
    const finalArchiveOk = !archiveRestore || archiveRestore.ok;

    const verifiedAll = Boolean(
      finalMeta &&
        finalTsOk &&
        finalTzOk &&
        finalLocOk &&
        finalAlbumsOk &&
        finalDescOk &&
        finalArchiveOk
    );

    let failCode = null;
    if (!finalTsOk || !finalTzOk || !uploadDateOk || !uploadTzOk) {
      failCode = "UPLOAD_DATE_MISMATCH";
    } else if (!finalLocOk || !uploadLocCheck.ok) {
      failCode = "UPLOAD_LOCATION_MISMATCH";
    }

    // 8. Trash old photo ONLY when verifiedAll && replaceOld
    let trashOldResult = null;
    if (replaceOld) {
      if (verifiedAll) {
        trashOldResult = await trashPhotoOnPage(page, key, log);
      } else {
        trashOldResult = {
          ok: false,
          skipped: true,
          reason: "新照片校验未全部通过，保留旧照片以避免数据丢失",
        };
      }
    }

    return {
      ok: verifiedAll && (!replaceOld || Boolean(trashOldResult?.ok)),
      ...(failCode && !verifiedAll ? { code: failCode } : {}),
      changed: true,
      mode: "file_backed_edit",
      oldKey: key,
      newKey,
      before: formatWallClock(current),
      target: formatWallClock(target),
      tzResolution: tzRes,
      locationPlan,
      livePhotoToMotion: isLivePhotoZip || isExistingMotionPhoto,
      motionMux: motionMuxInfo,
      download: {
        filename: dl.filename,
        size: dl.size,
        format: dlFormat,
        renamedExt: dl.renamedExt,
        livePhotoUnpacked: Boolean(dl.livePhotoUnpacked),
      },
      exifBefore,
      exifAfter,
      descRestore,
      favoriteRestored,
      albumRestores,
      archiveRestore,
      verifiedMeta: finalMeta,
      checks: {
        finalTsOk,
        finalTzOk,
        finalLocOk,
        finalAlbumsOk,
        finalDescOk,
        finalArchiveOk,
      },
      ...(finalLocCheck.reason ? { locationVerifyReason: finalLocCheck.reason } : {}),
      trashOld: trashOldResult,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export async function runEdit({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) {
    throw new Error("edit requires at least one mediaKey");
  }

  const opts = config.extra?.edit || {};
  if (opts.description != null || opts.clearDescription) {
    throw new Error(
      "edit no longer modifies descriptions (--description/--clear-description); use `gphotos describe`"
    );
  }

  const hasDate = Boolean(opts.date || opts.time || opts.tz || opts.shift);
  const hasLocation = Boolean(opts.location != null || opts.clearLocation);
  const autoLocationMode = Boolean(opts.autoLocation);
  const autoWindowHours = Number(
    opts.windowHours ?? opts.maxHours ?? config.locationBackfillMaxHours ?? 8
  );

  if (!hasDate && !hasLocation && !autoLocationMode && !opts.force) {
    throw new Error(
      "edit requires at least one operation: --date/--time/--tz/--shift, --location/--clear-location, or --auto-location"
    );
  }

  const dateEdit = hasDate
    ? {
        dateSpec: opts.date ? parseDateSpec(opts.date) : null,
        timeSpec: opts.time ? parseTimeSpec(opts.time) : null,
        tzSpec: opts.tz ? parseTzSpec(opts.tz) : null,
        shiftMs: opts.shift ? parseShiftSpec(opts.shift) : null,
      }
    : null;

  // Resolve explicit --location up-front via coordinates or Nominatim (zero UI writes)
  let explicitLocationPlan = { mode: "preserve" };
  if (opts.clearLocation) {
    explicitLocationPlan = { mode: "clear" };
  } else if (opts.location != null) {
    const geo = await resolveLocationTarget(opts.location, {
      pick: Number(opts.pick || 1),
    });
    if (!geo.ok) {
      return {
        mode: "edit",
        dryRun: Boolean(config.dryRun),
        requested: {
          date: opts.date || null,
          time: opts.time || null,
          tz: opts.tz || null,
          shift: opts.shift || null,
          location: opts.location,
          pick: Number(opts.pick || 1),
        },
        total: keys.length,
        succeeded: 0,
        failed: keys.length,
        error: geo.error,
        code: geo.code,
        geocode: geo,
        results: keys.map(key => ({ key, ok: false, code: geo.code, error: geo.error })),
      };
    }
    explicitLocationPlan = {
      mode: "set",
      source: geo.source,
      query: geo.query,
      lat: geo.lat,
      lng: geo.lng,
      displayName: geo.displayName,
      countryCode: geo.countryCode || null,
      pick: geo.pick,
      candidates: geo.candidates,
    };
  }

  // Plan automatic location backfill up-front
  let autoPlan = null;
  if (autoLocationMode) {
    await ensureRpcReady(page, { log });
    log(`auto-location: 读取 ${keys.length} 张照片的元数据…`);
    const targetRpc = await metaAll(page, keys, { concurrency: config.concurrency, log });
    const targets = keys.map(k => ({ key: k, ...(targetRpc.byKey.get(k) || {}) }));
    const needTargets = targets.filter(
      t => (opts.forceLocation || !hasExistingLocation(t)) && Number.isFinite(t.ts)
    );
    const span = computeBackfillSpan(needTargets, autoWindowHours);
    let anchors = [];
    if (needTargets.length) {
      log(`auto-location: 采集 ${span.isoFrom} ~ ${span.isoTo} 的 GPS 锚点照片…`);
      anchors = await collectLocationAnchors(page, span, { config, log });
      log(`auto-location: 找到 ${anchors.length} 个 GPS 锚点`);
    }
    autoPlan = planAutoLocation(targets, anchors, {
      windowHours: autoWindowHours,
      dryRun: config.dryRun,
      forceLocation: Boolean(opts.forceLocation),
    });
  }

  const replaceOld = opts.replace !== false && !opts.keepOld;
  const results = [];

  for (const key of keys) {
    const itemResult = { key, ok: true };
    const planEntry = autoPlan ? autoPlan.byKey.get(key) || null : null;
    let locationPlan = explicitLocationPlan;

    if (planEntry) {
      itemResult.autoLocation = { ...planEntry };
      if (planEntry.status === "ready" || planEntry.status === "would_backfill") {
        if (Number.isFinite(planEntry.inferredLat) && Number.isFinite(planEntry.inferredLng)) {
          locationPlan = {
            mode: "set",
            source: "auto_location",
            query: planEntry.query,
            lat: planEntry.inferredLat,
            lng: planEntry.inferredLng,
            displayName: planEntry.inferredLocationName || planEntry.query,
            countryCode: null,
            anchorKey: planEntry.anchorKey,
          };
          if (!config.dryRun) itemResult.autoLocation.status = "pending";
        } else {
          itemResult.ok = false;
          itemResult.code = "AUTO_LOCATION_COORDS_MISSING";
          itemResult.error = "GPS 锚点缺少经纬度坐标，无法写入 EXIF";
          results.push(itemResult);
          continue;
        }
      } else if (!hasDate) {
        results.push(itemResult);
        continue;
      } else if (planEntry.status !== "skipped_has_gps") {
        results.push(itemResult);
        continue;
      }
    }

    try {
      await openPhotoAndInfo(page, key, log);

      const preRpc = await metaAll(page, [key], { concurrency: 1, retries: 2, log }).catch(() => ({
        byKey: new Map(),
      }));
      const preMeta = preRpc.byKey.get(key) || null;
      if (preMeta) itemResult.name = preMeta.name;

      const res = await editFileBackedOnPhoto(page, key, {
        preMeta,
        dateEdit,
        locationPlan,
        opts,
        config,
        dryRun: config.dryRun,
        log,
      });
      itemResult.edit = res;
      if (itemResult.autoLocation?.status === "pending") {
        itemResult.autoLocation.status = res.ok ? "backfilled" : "error";
        if (!res.ok) itemResult.autoLocation.error = res.error || "file-backed location edit failed";
      }
      if (!res.ok) {
        itemResult.ok = false;
        if (res.code) itemResult.code = res.code;
        if (res.error) itemResult.error = res.error;
      }
    } catch (err) {
      if (err instanceof AuthHandoffError || err?.name === "AuthHandoffError") throw err;
      itemResult.ok = false;
      itemResult.error = String(err.message || err);
    }
    results.push(itemResult);
  }

  const succeeded = results.filter(r => r.ok).length;
  const failed = results.length - succeeded;

  return {
    mode: "edit",
    dryRun: Boolean(config.dryRun),
    requested: {
      date: opts.date || null,
      time: opts.time || null,
      tz: opts.tz || null,
      shift: opts.shift || null,
      replace: replaceOld ? "yes" : "no",
      force: Boolean(opts.force),
      location: opts.clearLocation ? "<CLEAR>" : opts.location ?? null,
      pick: hasLocation && !opts.clearLocation ? Number(opts.pick || 1) : null,
      ...(autoLocationMode
        ? {
            autoLocation: true,
            windowHours: autoPlan.windowHours,
            forceLocation: Boolean(opts.forceLocation),
          }
        : {}),
    },
    total: results.length,
    succeeded,
    failed,
    ...(autoLocationMode
      ? {
          autoLocation: {
            windowHours: autoPlan.windowHours,
            dryRun: Boolean(config.dryRun),
            total: results.length,
            backfilled: results.filter(r => r.autoLocation?.status === "backfilled").length,
            wouldBackfill: results.filter(r => r.autoLocation?.status === "would_backfill").length,
            skippedHasGps: results.filter(r => r.autoLocation?.status === "skipped_has_gps").length,
            noAnchor: results.filter(r => r.autoLocation?.status === "no_anchor_within_window").length,
            noTimestamp: results.filter(r => r.autoLocation?.status === "no_timestamp").length,
            errors: results.filter(
              r => r.autoLocation?.status === "error" || (r.autoLocation && !r.ok)
            ).length,
          },
        }
      : {}),
    results,
  };
}
