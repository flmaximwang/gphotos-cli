/**
 * edit.mjs — Edit Google Photos metadata (date/time/timezone, location, description)
 * and optional EXIF-rewrite + re-upload (--rewrite-exif) to keep file EXIF and Google Photos
 * timezone strictly synchronized.
 *
 * Supported CLI forms (via gphotos.sh):
 *   gphotos.sh edit <key...> [--date "YYYY-MM-DD[ HH:MM]"] [--time "HH:MM"]
 *                            [--tz "+08:00" | "Asia/Shanghai" | "auto" | "keep"] [--shift "+2h"]
 *                            [--rewrite-exif [--keep-old] [--write-gps] [--force]]
 *                            [--location "Place" | --clear-location] [--pick 1]
 *                            [--description "Text" | --caption "Text" | --clear-description] [--append]
 *                            [--dry-run]
 *   gphotos.sh edit date <key...> [--date ...] [--time ...] [--tz ...] [--shift ...] [--rewrite-exif ...] [--dry-run]
 *   gphotos.sh edit location <key...> ["Place" | --location "Place" | --clear] [--pick 1] [--dry-run]
 *   gphotos.sh edit description|caption <key...> ["Text" | --text "Text" | --clear] [--append] [--dry-run]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureRpcReady, loadFeed, scanFeed, waitFor } from "./lib/browser.mjs";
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
import { readRecentAddedKeys, uploadFilesOnPage } from "./upload.mjs";
import { selectAllByKeys } from "./lib/selection.mjs";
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
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i
  );
  if (!m) {
    throw new Error(
      `invalid --date "${raw}" (expected YYYY-MM-DD or YYYY-MM-DD HH:MM or ISO-8601)`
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

  // 1. Explicit --tz takes precedence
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

  // 2. Inline timezone offset inside --date (e.g. 2025-10-01T01:00+08:00)
  if (dateEdit?.dateSpec?.tzOffsetMs != null) {
    return {
      ok: true,
      offsetMs: dateEdit.dateSpec.tzOffsetMs,
      ianaTz: null,
      mode: "date_inline",
      source: "date_inline",
    };
  }

  // 3. Default behavior: resolve timezone from the photo's location (fallback to existing TZ if no location)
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

/**
 * True when a photo already carries a location of its own (camera GPS, manual
 * location coordinates, or a reverse-geocoded place name).
 */
export function hasExistingLocation(meta) {
  if (!meta || typeof meta !== "object") return false;
  if (meta.hasCameraGps) return true;
  if (Number.isFinite(meta.lat) && Number.isFinite(meta.lng)) return true;
  if (Number.isFinite(meta.locationLat) && Number.isFinite(meta.locationLng)) return true;
  if (typeof meta.locationName === "string" && meta.locationName.trim()) return true;
  return false;
}

/**
 * Compute the time span that must be harvested for GPS anchors: the min/max capture
 * timestamps of the photos needing a location, padded by `windowHours` on both sides.
 * Returns `null` when no candidate has a usable timestamp.
 */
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

/**
 * Pure planner for `edit --auto-location`. Decides, per target photo, whether the
 * location can be inferred from a nearby-in-time GPS photo, and what to write.
 *
 * @param {Array} targets - `[{ key, ts, lat, lng, locationName, hasCameraGps, ... }]`
 * @param {Array} anchors - Candidate GPS-bearing photos (same shape, any time range)
 * @param {object} options
 * @param {number} [options.windowHours=8] - Max |dt| between photo and GPS anchor
 * @param {boolean} [options.dryRun=false] - When true, matched entries are `would_backfill`
 * @param {boolean} [options.forceLocation=false] - Re-locate photos that already have GPS
 * @returns {{windowHours:number,windowMs:number,span:object|null,byKey:Map,results:Array,summary:object}}
 */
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

/**
 * Harvest GPS-bearing photos around a time span (feed pagination + fDcn4b metadata),
 * used as anchors for `edit --auto-location`.
 */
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

export function fromDialogFields(fields) {
  const year = Number(fields.Year);
  const month = Number(fields.Month);
  const day = Number(fields.Day);
  let hour24 = Number(fields.Hour);
  const minute = Number(fields.Minutes);
  if (fields.hasAmPm) {
    const ap = String(fields.AMPM || "").trim().toUpperCase();
    if (ap === "AM" || ap === "上午") {
      hour24 = hour24 === 12 ? 0 : hour24;
    } else if (ap === "PM" || ap === "下午") {
      hour24 = hour24 === 12 ? 12 : hour24 + 12;
    }
  }
  const tzOffsetMs =
    fields.tzDataValue != null && fields.tzDataValue !== ""
      ? Number(fields.tzDataValue)
      : null;
  return { year, month, day, hour24, minute, second: 0, tzOffsetMs };
}

export function toDialogFields(dt, hasAmPm) {
  let hourStr;
  let ampm = null;
  if (hasAmPm) {
    ampm = dt.hour24 >= 12 ? "PM" : "AM";
    const h12 = dt.hour24 % 12 === 0 ? 12 : dt.hour24 % 12;
    hourStr = pad2(h12);
  } else {
    hourStr = pad2(dt.hour24);
  }
  return {
    Year: String(dt.year),
    Month: pad2(dt.month),
    Day: pad2(dt.day),
    Hour: hourStr,
    Minutes: pad2(dt.minute),
    AMPM: ampm,
    tzDataValue: dt.tzOffsetMs != null ? String(dt.tzOffsetMs) : null,
  };
}

export function formatWallClock(dt) {
  if (!dt || !Number.isFinite(dt.year)) return null;
  const base = `${dt.year}-${pad2(dt.month)}-${pad2(dt.day)} ${pad2(dt.hour24)}:${pad2(dt.minute)}`;
  const tz = formatTzOffset(dt.tzOffsetMs);
  return tz ? `${base} ${tz}` : base;
}

function sameDateTime(a, b) {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour24 === b.hour24 &&
    a.minute === b.minute &&
    a.tzOffsetMs === b.tzOffsetMs
  );
}

// ---------------------------------------------------------------------------
// Browser helpers
// ---------------------------------------------------------------------------

async function openPhotoAndInfo(page, key, log) {
  await page.goto(`https://photos.google.com/photo/${encodeURIComponent(key)}`, {
    waitUntil: "domcontentloaded",
    timeout: 45000,
  });

  await waitFor(
    page,
    async () => {
      const st = await page.evaluate(() => {
        if (/accounts\.google\.com/i.test(location.href)) return "LOGIN";
        const notFound = /404|can't find|找不到/i.test(document.title || "");
        if (notFound) return "NOT_FOUND";
        const hasToolbar = !!document.querySelector(
          'button[aria-label="Open info"], button[aria-label="Close info"], button[aria-label="打开信息"], button[aria-label="关闭信息"], [aria-label^="Date taken"], textarea[aria-label="Description"], textarea[aria-label="说明"]'
        );
        return hasToolbar ? "READY" : null;
      });
      if (st === "LOGIN") throw new Error("Google 账号未登录（已跳转至登录页）");
      if (st === "NOT_FOUND") throw new Error(`照片不存在或无权访问: ${key}`);
      return st === "READY";
    },
    { timeoutMs: 25000, intervalMs: 400, desc: `photo page ${key}` }
  );

  const infoVisible = async () =>
    await page.evaluate(() => {
      const W = window.innerWidth;
      const hit = [...document.querySelectorAll(
        'textarea[aria-label="Description"], textarea[aria-label="说明"], [aria-label^="Date taken"], [aria-label*="拍摄日期"]'
      )].find(e => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left > W * 0.5;
      });
      return !!hit;
    });

  await page.waitForTimeout(600);

  if (!(await infoVisible())) {
    const openBtnRect = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(e => {
        const r = e.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.height > 0 &&
          /^(Open info|Info|打开信息|信息)$/i.test((e.getAttribute("aria-label") || "").trim())
        );
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (openBtnRect) {
      await page.mouse.click(openBtnRect.x, openBtnRect.y);
    } else {
      await page.keyboard.press("i");
    }
    try {
      await waitFor(page, infoVisible, {
        timeoutMs: 5000,
        intervalMs: 300,
        desc: `info panel for ${key}`,
      });
    } catch {
      // Retry once via keyboard shortcut 'i' in case Wiz hydrated late
      await page.keyboard.press("i");
      await waitFor(page, infoVisible, {
        timeoutMs: 10000,
        intervalMs: 300,
        desc: `info panel for ${key}`,
      });
    }
  }
  await page.waitForTimeout(400);
  log(`已打开照片信息面板: ${key}`);
}

async function clearAndType(page, selectorOrRect, value, { useInsertText = false } = {}) {
  if (typeof selectorOrRect === "object" && selectorOrRect !== null) {
    await page.mouse.click(selectorOrRect.x, selectorOrRect.y);
  } else {
    await page.click(selectorOrRect);
  }
  await page.waitForTimeout(120);
  await page.evaluate(() => {
    const el = document.activeElement;
    if (el && typeof el.select === "function") el.select();
  });
  await page.keyboard.press("Meta+a").catch(() => {});
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(80);
  const remaining = await page.evaluate(() => {
    const el = document.activeElement;
    return el && "value" in el ? el.value : "";
  });
  if (remaining) {
    await page.evaluate(() => {
      const el = document.activeElement;
      if (el && typeof el.select === "function") el.select();
    });
    await page.keyboard.press("Control+a").catch(() => {});
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(80);
  }

  const text = String(value ?? "");
  if (!text) return;

  if (useInsertText && typeof page.keyboard?.insertText === "function") {
    await page.keyboard.insertText(text);
    await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Process" }));
    });
  } else if (useInsertText) {
    await page.evaluate(val => {
      const el = document.activeElement;
      if (!el) return;
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc?.set) desc.set.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, text);
  } else {
    await page.keyboard.type(text, { delay: 30 });
  }
  await page.waitForTimeout(120);
}

async function closeDialogSafely(page) {
  await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return;
    const btn = [...dlg.querySelectorAll('button, [role="button"]')].find(b => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const s = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim();
      return /^(cancel|close|取消|关闭)$/i.test(s);
    });
    if (btn) btn.click();
  });
  await page.waitForTimeout(500);
}

async function waitDialogClosed(page, timeoutMs = 12000) {
  await waitFor(
    page,
    async () =>
      await page.evaluate(() => {
        const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(d => {
          const r = d.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        return dlgs.length === 0;
      }),
    { timeoutMs, intervalMs: 300, desc: "dialog close" }
  );
}

async function readSidebarSnapshot(page) {
  return await page.evaluate(() => {
    const W = window.innerWidth;
    const inSidebar = e => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left > W * 0.5;
    };
    const dateEl = [...document.querySelectorAll('[aria-label^="Date taken"], [aria-label*="拍摄日期"]')].find(inSidebar);
    const timeEl = [...document.querySelectorAll('[aria-label^="Time taken"], [aria-label*="拍摄时间"]')].find(inSidebar);
    const tzEl = [...document.querySelectorAll('span[aria-label^="GMT"], span[aria-label^="UTC"]')].find(inSidebar);
    const locEl = [...document.querySelectorAll(
      '[aria-label="Edit location"], [aria-label="Add a location"], [aria-label="修改地点"], [aria-label="编辑地点"], [aria-label="添加地点"]'
    )].find(inSidebar);
    const descEl = [...document.querySelectorAll('textarea[aria-label="Description"], textarea[aria-label="说明"]')].find(inSidebar);

    const locLabel = locEl ? locEl.getAttribute("aria-label") || "" : "";
    const locText = locEl ? (locEl.innerText || "").replace(/\s+/g, " ").trim() : null;
    const isAddLoc = /add a location|添加地点/i.test(locLabel);

    return {
      dateText: dateEl ? (dateEl.innerText || "").trim() : null,
      timeText: timeEl ? (timeEl.innerText || "").trim() : null,
      tzText: tzEl ? (tzEl.innerText || "").trim() : null,
      locationText: isAddLoc ? null : locText,
      locationAriaLabel: locLabel || null,
      description: descEl ? descEl.value || "" : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Photo-page single-item controls (status inspection, favorite, archive, trash)
// ---------------------------------------------------------------------------

async function clickTopBarMoreOptions(page) {
  const rect = await page.evaluate(() => {
    const cands = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].filter(el => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
      const lbl = (el.getAttribute("aria-label") || "").trim();
      return /^(More options|更多选项)$/i.test(lbl);
    });
    if (!cands.length) return null;
    const r = cands[cands.length - 1].getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!rect) return false;
  await page.mouse.click(rect.x, rect.y);
  return true;
}

async function inspectPhotoPageStatus(page) {
  const favorited = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 120;
    });
    return btns.some(b => /^(Unfavorite|Remove from favorites|取消收藏)$/i.test((b.getAttribute("aria-label") || "").trim()));
  });

  let archived = false;
  const opened = await clickTopBarMoreOptions(page);
  if (opened) {
    await page.waitForTimeout(550);
    archived = await page.evaluate(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      return items.some(el => {
        const s = ((el.getAttribute("aria-label") || "") + " " + (el.innerText || "")).trim();
        return /\bunarchive\b|取消归档/i.test(s);
      });
    });
    // Close menu cleanly by clicking the top-bar More options button again
    await clickTopBarMoreOptions(page).catch(() => {});
    await page.waitForTimeout(250);
  }
  return { favorited, archived };
}

async function favoritePhotoOnPage(page, log) {
  const rect = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(el => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
      return /^(Favorite|Add to favorites|收藏)$/i.test((el.getAttribute("aria-label") || "").trim());
    });
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (rect) {
    await page.mouse.click(rect.x, rect.y);
    await page.waitForTimeout(600);
    log("  已恢复收藏状态");
    return true;
  }
  return false;
}

async function archivePhotoOnPage(page, key, log) {
  await openPhotoAndInfo(page, key, log);
  const opened = await clickTopBarMoreOptions(page);
  if (!opened) return { ok: false, error: "未找到照片页 More options 按钮" };
  await page.waitForTimeout(550);
  const itemRect = await page.evaluate(() => {
    const items = [...document.querySelectorAll('[role="menuitem"]')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const hit = items.find(el => {
      const aria = (el.getAttribute("aria-label") || "").trim();
      const text = (el.innerText || "").trim();
      if (/unarchive|取消归档/i.test(aria) || /unarchive|取消归档/i.test(text)) return false;
      return /^(archive|归档)(\b|\s|-|$)/i.test(aria) || /^(archive|归档)(\b|\s|\n|-|$)/i.test(text);
    });
    if (!hit) return null;
    const r = hit.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!itemRect) {
    await clickTopBarMoreOptions(page).catch(() => {});
    return { ok: false, error: "菜单中未找到 Archive 选项" };
  }
  await page.mouse.click(itemRect.x, itemRect.y);
  await page.waitForTimeout(1500);
  log(`  已恢复归档状态: ${key}`);
  return { ok: true };
}

async function trashPhotoOnPage(page, key, log) {
  await page.goto(`https://photos.google.com/photo/${encodeURIComponent(key)}`, {
    waitUntil: "domcontentloaded",
    timeout: 45000,
  });
  await waitFor(
    page,
    () =>
      page.evaluate(() => {
        if (/accounts\.google\.com/i.test(location.href)) return "LOGIN";
        const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(el => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
          return /move to trash|^delete$|移到回收站|移至回收站|删除/i.test(
            (el.getAttribute("aria-label") || "").trim()
          );
        });
        return btn ? "READY" : null;
      }),
    { timeoutMs: 20000, intervalMs: 300, desc: `trash button on ${key}` }
  );
  // Wait for Wiz top-bar event handlers to finish hydrating
  await page.waitForTimeout(1800);

  let clickedBtn = null;
  const dialogs = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const btnInfo = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(el => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
        return /move to trash|^delete$|移到回收站|移至回收站|删除/i.test(
          (el.getAttribute("aria-label") || "").trim()
        );
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { label: btn.getAttribute("aria-label"), x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (btnInfo) {
      await page.mouse.click(btnInfo.x, btnInfo.y);
      clickedBtn = btnInfo.label;
    } else {
      await page.keyboard.press("Shift+3");
      clickedBtn = "Shift+3";
    }
    await page.waitForTimeout(1400);

    for (let round = 0; round < 5; round++) {
      const st = await page.evaluate(() => {
        const dlg = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].find(d => {
          const r = d.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!dlg) return null;
        return (dlg.innerText || "").replace(/\s+/g, " ").slice(0, 140);
      });
      if (!st) break;
      dialogs.push(st);

      const targetBtn = await page.evaluate(() => {
        const dlg = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].find(d => {
          const r = d.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!dlg) return null;
        const btns = [...dlg.querySelectorAll('button, [role="button"]')].filter(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const wants = [
          /got it|continue|知道了|继续/i,
          /move .*trash|delete|移到回收站|移至回收站|删除/i,
        ];
        for (const re of wants) {
          const hit = btns.find(
            b =>
              re.test((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")) &&
              !/cancel|取消/i.test(b.innerText || "")
          );
          if (hit) {
            const r = hit.getBoundingClientRect();
            return {
              text: (hit.innerText || hit.getAttribute("aria-label") || "").trim(),
              x: r.left + r.width / 2,
              y: r.top + r.height / 2,
            };
          }
        }
        return null;
      });
      if (targetBtn) {
        await page.mouse.click(targetBtn.x, targetBtn.y);
      }
      const acted = targetBtn ? targetBtn.text : null;
      log(`  旧图移入回收站弹窗 ${round}: ${st.slice(0, 80)} -> ${acted}`);
      await page.waitForTimeout(1600);
    }

    await page.waitForTimeout(1200);
    const currentUrl = await page.evaluate(() => location.href).catch(() => "");
    if (!currentUrl.includes(key)) {
      log(`  旧图已移入回收站: ${key} (leftPhoto=true, attempt=${attempt + 1})`);
      return { ok: true, key, clickedBtn, dialogs, leftOldPhoto: true };
    }
    if (attempt === 0) {
      log(`  旧图移入回收站第 1 次未跳转，重试: ${key}`);
      await page.waitForTimeout(1000);
    }
  }

  log(`  旧图移入回收站未确认离开原页: ${key} (leftPhoto=false)`);
  return { ok: false, key, clickedBtn, dialogs, leftOldPhoto: false };
}

// ---------------------------------------------------------------------------
// 1. Edit Date & Time (in-place UI)
// ---------------------------------------------------------------------------

async function editDateOnPage(page, dateEdit, { preMeta = null, dryRun, log }) {
  const dateBtnRect = await page.evaluate(() => {
    const W = window.innerWidth;
    const el = [...document.querySelectorAll('[aria-label^="Date taken"], [aria-label*="拍摄日期"]')].find(e => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left > W * 0.5;
    });
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!dateBtnRect) {
    return { ok: false, code: "DATE_CONTROL_NOT_FOUND", error: "未在信息面板中找到日期修改入口" };
  }

  await page.mouse.click(dateBtnRect.x, dateBtnRect.y);
  await waitFor(
    page,
    () =>
      page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"]');
        return !!(dlg && dlg.querySelector('input[aria-label="Year"], input[aria-label="年"]'));
      }),
    { timeoutMs: 10000, intervalMs: 250, desc: "edit date dialog" }
  );
  await page.waitForTimeout(300);
  // The TZ option list renders asynchronously: right after the dialog opens it holds
  // only the currently selected offset, and the full list arrives a few hundred ms
  // later. Snapshotting too early leaves availableTzValues short and makes any TZ
  // change fail with UNSUPPORTED_TIMEZONE. Poll until the full list settles.
  try {
    await waitFor(
      page,
      () =>
        page.evaluate(() =>
          document.querySelectorAll('[role="dialog"] [role="listbox"] [role="option"]').length >= 2
        ),
      { timeoutMs: 4000, intervalMs: 100, desc: "timezone option list" }
    );
  } catch {
    // Fall through: a photo whose dialog really has a single offset will be
    // reported by the UNSUPPORTED_TIMEZONE guard below.
  }
  await page.waitForTimeout(150);

  const dlgState = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const findInp = re =>
      [...dlg.querySelectorAll("input")].find(i => re.test((i.getAttribute("aria-label") || "").trim()));
    const mapField = inp => {
      if (!inp) return null;
      const r = inp.getBoundingClientRect();
      return { value: inp.value, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    const Year = mapField(findInp(/^(Year|年)$/i));
    const Month = mapField(findInp(/^(Month|月)$/i));
    const Day = mapField(findInp(/^(Day|日)$/i));
    const Hour = mapField(findInp(/^(Hour|时|小时)$/i));
    const Minutes = mapField(findInp(/^(Minutes|Minute|分|分钟)$/i));
    const AMPM = mapField(findInp(/^(AM\/PM|上午\/下午)$/i));

    const tzCombo = dlg.querySelector('div[role="combobox"]');
    const tzComboRect = tzCombo
      ? (() => {
          const r = tzCombo.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()
      : null;

    // Use page-level query to capture all 32 TZ options regardless of listbox visibility
    const tzOpts = [...document.querySelectorAll('[role="listbox"] [role="option"]')].map(o => ({
      dataValue: o.getAttribute("data-value"),
      selected: o.getAttribute("aria-selected") === "true",
      text: (o.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80),
    })).filter(o => o.dataValue != null);
    const selectedTz = tzOpts.find(o => o.selected) || null;

    return {
      Year,
      Month,
      Day,
      Hour,
      Minutes,
      AMPM,
      hasAmPm: Boolean(AMPM),
      tzDataValue: selectedTz ? selectedTz.dataValue : null,
      tzText: selectedTz ? selectedTz.text : null,
      availableTzValues: tzOpts.map(o => o.dataValue),
      tzComboRect,
    };
  });

  if (!dlgState.Year || !dlgState.Month || !dlgState.Day || !dlgState.Hour || !dlgState.Minutes) {
    await closeDialogSafely(page);
    return { ok: false, code: "DATE_DIALOG_INPUTS_MISSING", error: "日期弹窗缺少预期输入框" };
  }

  const current = fromDialogFields({
    Year: dlgState.Year.value,
    Month: dlgState.Month.value,
    Day: dlgState.Day.value,
    Hour: dlgState.Hour.value,
    Minutes: dlgState.Minutes.value,
    AMPM: dlgState.AMPM?.value,
    hasAmPm: dlgState.hasAmPm,
    tzDataValue: dlgState.tzDataValue,
  });

  // First compute target wall clock (without overriding tz yet), then resolve timezone (default: photo's location TZ)
  const wallTarget = computeTargetDateTime(current, {
    dateSpec: dateEdit.dateSpec,
    timeSpec: dateEdit.timeSpec,
    shiftMs: dateEdit.shiftMs,
  });
  const locInfo = extractLocationInfoFromMeta(preMeta);
  const tzRes = resolveTargetTimezone(dateEdit, locInfo, wallTarget, current.tzOffsetMs);
  if (!tzRes.ok) {
    await closeDialogSafely(page);
    return {
      ok: false,
      code: tzRes.code,
      before: formatWallClock(current),
      error: tzRes.error,
    };
  }

  const target = { ...wallTarget, tzOffsetMs: tzRes.offsetMs };
  const beforeFmt = formatWallClock(current);
  const targetFmt = formatWallClock(target);

  if (
    target.tzOffsetMs != null &&
    target.tzOffsetMs !== current.tzOffsetMs &&
    !dlgState.availableTzValues.includes(String(target.tzOffsetMs))
  ) {
    await closeDialogSafely(page);
    return {
      ok: false,
      code: "UNSUPPORTED_TIMEZONE",
      before: beforeFmt,
      target: targetFmt,
      tzResolution: tzRes,
      error: `Google Photos 时区列表中不包含偏移 ${formatTzOffset(target.tzOffsetMs)} (${target.tzOffsetMs}ms)`,
    };
  }

  if (sameDateTime(current, target)) {
    await closeDialogSafely(page);
    return {
      ok: true,
      changed: false,
      before: beforeFmt,
      after: beforeFmt,
      tzResolution: tzRes,
    };
  }

  if (dryRun) {
    await closeDialogSafely(page);
    return {
      ok: true,
      dryRun: true,
      before: beforeFmt,
      target: targetFmt,
      tzResolution: tzRes,
      exifNote: "UI 模式仅修改 Google Photos 云端元数据，不改原图 EXIF；如需同步改 EXIF 并重传请加 --rewrite-exif",
    };
  }

  const targetFields = toDialogFields(target, dlgState.hasAmPm);
  const curFields = toDialogFields(current, dlgState.hasAmPm);

  const edits = [
    ["Year", dlgState.Year, curFields.Year, targetFields.Year],
    ["Month", dlgState.Month, curFields.Month, targetFields.Month],
    ["Day", dlgState.Day, curFields.Day, targetFields.Day],
    ["Hour", dlgState.Hour, curFields.Hour, targetFields.Hour],
    ["Minutes", dlgState.Minutes, curFields.Minutes, targetFields.Minutes],
  ];
  if (dlgState.hasAmPm && dlgState.AMPM) {
    edits.push(["AMPM", dlgState.AMPM, curFields.AMPM, targetFields.AMPM]);
  }

  for (const [name, rect, prevVal, nextVal] of edits) {
    if (prevVal === nextVal) continue;
    log(`  date field ${name}: ${prevVal} -> ${nextVal}`);
    await clearAndType(page, rect, nextVal, { useInsertText: false });
  }

  if (target.tzOffsetMs != null && target.tzOffsetMs !== current.tzOffsetMs && dlgState.tzComboRect) {
    log(
      `  date tz: ${formatTzOffset(current.tzOffsetMs)} -> ${formatTzOffset(target.tzOffsetMs)} (${tzRes.mode}${
        tzRes.ianaTz ? `:${tzRes.ianaTz}` : ""
      })`
    );
    await page.mouse.click(dlgState.tzComboRect.x, dlgState.tzComboRect.y);
    await page.waitForTimeout(450);
    const optRect = await page.evaluate(dv => {
      const dlg = document.querySelector('[role="dialog"]');
      const opt = [...(dlg || document).querySelectorAll('[role="listbox"] [role="option"]')].find(
        o => o.getAttribute("data-value") === String(dv)
      );
      if (!opt) return null;
      opt.scrollIntoView({ block: "center" });
      const r = opt.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, target.tzOffsetMs);
    if (!optRect) {
      await closeDialogSafely(page);
      return {
        ok: false,
        code: "TIMEZONE_SELECT_FAILED",
        before: beforeFmt,
        target: targetFmt,
        tzResolution: tzRes,
        error: `未能点击时区选项 ${formatTzOffset(target.tzOffsetMs)}`,
      };
    }
    await page.mouse.click(optRect.x, optRect.y);
    await page.waitForTimeout(350);
  }

  const saveClicked = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return null;
    const btn = [...dlg.querySelectorAll('button, [role="button"]')].find(b => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const t = (b.innerText || "").trim();
      return /^(Save|保存)$/i.test(t);
    });
    if (!btn) return null;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return "DISABLED";
    btn.click();
    return "CLICKED";
  });

  if (saveClicked !== "CLICKED") {
    await closeDialogSafely(page);
    return {
      ok: false,
      code: saveClicked === "DISABLED" ? "DATE_SAVE_DISABLED" : "DATE_SAVE_NOT_FOUND",
      before: beforeFmt,
      target: targetFmt,
      tzResolution: tzRes,
      error:
        saveClicked === "DISABLED"
          ? "日期弹窗的 Save 按钮处于禁用状态（可能输入格式被拒绝）"
          : "未找到日期弹窗的 Save 按钮",
    };
  }

  await waitDialogClosed(page, 15000);
  await page.waitForTimeout(1000);
  const snap = await readSidebarSnapshot(page);
  return {
    ok: true,
    changed: true,
    before: beforeFmt,
    target: targetFmt,
    tzResolution: tzRes,
    uiAfter: [snap.dateText, snap.timeText, snap.tzText].filter(Boolean).join(" "),
    expectedEpochMs:
      target.tzOffsetMs != null
        ? Date.UTC(target.year, target.month - 1, target.day, target.hour24, target.minute) -
          target.tzOffsetMs
        : null,
    expectedTzOffsetMs: target.tzOffsetMs,
    exifNote: "UI 模式仅修改 Google Photos 云端元数据，不改原图 EXIF；如需同步改 EXIF 并重传请加 --rewrite-exif",
  };
}

// ---------------------------------------------------------------------------
// 2. Edit Location
// ---------------------------------------------------------------------------

async function editLocationOnPage(page, locEdit, { dryRun, log }) {
  const beforeSnap = await readSidebarSnapshot(page);
  const beforeLoc = beforeSnap.locationText;

  const locRect = await page.evaluate(() => {
    const W = window.innerWidth;
    const el = [...document.querySelectorAll(
      '[aria-label="Add a location"], [aria-label="Edit location"], [aria-label="添加地点"], [aria-label="修改地点"], [aria-label="编辑地点"]'
    )].find(e => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left > W * 0.5;
    });
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      ariaLabel: el.getAttribute("aria-label"),
    };
  });

  if (!locRect) {
    return { ok: false, code: "LOCATION_CONTROL_NOT_FOUND", error: "未在信息面板中找到地点修改入口" };
  }

  await page.mouse.click(locRect.x, locRect.y);

  let outcome = null;
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    outcome = await page.evaluate(() => {
      const dlg = [...document.querySelectorAll('[role="dialog"]')].find(d => {
        const r = d.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && d.querySelector("input");
      });
      if (dlg) return "DIALOG";
      const body = document.body.innerText || "";
      if (/can't edit locations added by your camera|无法修改相机添加的位置|无法修改由相机添加的地点/i.test(body)) {
        return "CAMERA_LOCKED";
      }
      return null;
    });
    if (outcome) break;
    await page.waitForTimeout(250);
  }

  if (outcome === "CAMERA_LOCKED") {
    return {
      ok: false,
      code: "CAMERA_GPS_LOCKED",
      before: beforeLoc,
      error: "Google Photos 不允许修改相机 EXIF 写入的位置（Can't edit locations added by your camera）",
    };
  }
  if (outcome !== "DIALOG") {
    return {
      ok: false,
      code: "LOCATION_DIALOG_TIMEOUT",
      before: beforeLoc,
      error: "点击地点按钮后未弹出地点编辑窗口",
    };
  }

  if (locEdit.clear) {
    if (!beforeLoc) {
      await closeDialogSafely(page);
      return { ok: true, changed: false, before: null, after: null };
    }
    if (dryRun) {
      await closeDialogSafely(page);
      return { ok: true, dryRun: true, before: beforeLoc, target: null };
    }
    const noLocRect = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const opt = [...(dlg || document).querySelectorAll('li[role="option"], [role="listbox"] [role="option"]')].find(o => {
        const r = o.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /^(No location|无地点|没有位置)$/i.test((o.innerText || "").trim());
      });
      if (!opt) return null;
      const r = opt.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (!noLocRect) {
      await closeDialogSafely(page);
      return { ok: false, code: "NO_LOCATION_OPTION_MISSING", before: beforeLoc, error: "弹窗中未找到 No location 选项" };
    }
    await page.mouse.click(noLocRect.x, noLocRect.y);
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const b = dlg && [...dlg.querySelectorAll("button")].find(x => /^(Save|保存)$/i.test((x.innerText || "").trim()) && x.getBoundingClientRect().width > 0);
      if (b) b.click();
    });
    await waitDialogClosed(page, 12000).catch(() => closeDialogSafely(page));
    await page.waitForTimeout(1200);
    const afterSnap = await readSidebarSnapshot(page);
    return { ok: true, changed: true, before: beforeLoc, target: null, uiAfter: afterSnap.locationText };
  }

  const inputRect = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const inp = dlg?.querySelector('input[aria-label="Select a location"], input[role="combobox"], input');
    if (!inp) return null;
    const r = inp.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!inputRect) {
    await closeDialogSafely(page);
    return { ok: false, code: "LOCATION_INPUT_MISSING", before: beforeLoc, error: "地点弹窗中未找到输入框" };
  }

  log(`  location query: "${locEdit.query}" (pick=${locEdit.pick || "auto"})`);
  await clearAndType(page, inputRect, locEdit.query, { useInsertText: true });

  let candidates = [];
  const suggestDeadline = Date.now() + 6000;
  while (Date.now() < suggestDeadline) {
    candidates = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      if (!dlg) return [];
      return [...dlg.querySelectorAll('li[role="option"], [role="listbox"] [role="option"]')]
        .filter(o => {
          const r = o.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const t = (o.innerText || "").replace(/\s+/g, " ").trim();
          return t.length > 0 && !/^(No location|无地点|没有位置)$/i.test(t);
        })
        .map((o, idx) => {
          const r = o.getBoundingClientRect();
          return {
            index: idx + 1,
            text: (o.innerText || "").replace(/\s+/g, " ").trim(),
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
          };
        });
    });
    if (candidates.length > 0) break;
    await page.waitForTimeout(300);
  }

  if (!candidates.length) {
    await closeDialogSafely(page);
    return {
      ok: false,
      code: "LOCATION_NOT_FOUND",
      before: beforeLoc,
      query: locEdit.query,
      error: `Google Places 未返回匹配的地点候选: "${locEdit.query}"`,
    };
  }

  let pickIdx = (locEdit.pick || 1) - 1;
  if (Array.isArray(locEdit.preferTokens) && locEdit.preferTokens.length && !locEdit.explicitPick) {
    const tokens = locEdit.preferTokens
      .flatMap(t => String(t || "").toLowerCase().split(/[,，\s]+/))
      .filter(t => t.length >= 2);
    let bestScore = -1;
    candidates.forEach((c, idx) => {
      const lower = c.text.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (lower.includes(tok)) score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        pickIdx = idx;
      }
    });
  }

  if (pickIdx < 0 || pickIdx >= candidates.length) {
    await closeDialogSafely(page);
    return {
      ok: false,
      code: "PICK_OUT_OF_RANGE",
      before: beforeLoc,
      query: locEdit.query,
      pick: locEdit.pick,
      candidates: candidates.map(c => ({ index: c.index, text: c.text })),
      error: `--pick ${locEdit.pick} 超出候选数量（共 ${candidates.length} 项）`,
    };
  }

  const chosen = candidates[pickIdx];
  const publicCandidates = candidates.map(c => ({ index: c.index, text: c.text }));

  if (dryRun) {
    await closeDialogSafely(page);
    return {
      ok: true,
      dryRun: true,
      before: beforeLoc,
      query: locEdit.query,
      pick: chosen.index,
      selectedCandidate: chosen.text,
      candidates: publicCandidates,
    };
  }

  await page.mouse.click(chosen.x, chosen.y);
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const b = dlg && [...dlg.querySelectorAll("button")].find(x => /^(Save|保存)$/i.test((x.innerText || "").trim()) && x.getBoundingClientRect().width > 0);
    if (b) b.click();
  });
  await waitDialogClosed(page, 12000).catch(() => closeDialogSafely(page));
  await page.waitForTimeout(1200);
  const afterSnap = await readSidebarSnapshot(page);

  return {
    ok: true,
    changed: true,
    before: beforeLoc,
    query: locEdit.query,
    pick: chosen.index,
    selectedCandidate: chosen.text,
    uiAfter: afterSnap.locationText,
  };
}

// ---------------------------------------------------------------------------
// 3. Edit Description (照片说明)
// ---------------------------------------------------------------------------

async function editDescriptionOnPage(page, descEdit, { dryRun, log }) {
  const taInfo = await page.evaluate(() => {
    const W = window.innerWidth;
    const ta = [...document.querySelectorAll('textarea[aria-label="Description"], textarea[aria-label="说明"]')].find(e => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left > W * 0.5;
    });
    if (!ta) return null;
    ta.scrollIntoView({ block: "center" });
    const r = ta.getBoundingClientRect();
    return {
      value: ta.value || "",
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    };
  });

  if (!taInfo) {
    return { ok: false, code: "DESCRIPTION_CONTROL_NOT_FOUND", error: "未在信息面板中找到照片说明输入框" };
  }

  const before = taInfo.value;
  let target;
  if (descEdit.clear) {
    target = "";
  } else if (descEdit.append) {
    target = before ? `${before}\n${descEdit.text}` : descEdit.text;
  } else {
    target = descEdit.text;
  }

  if (target === before) {
    return { ok: true, changed: false, before, after: before };
  }

  if (dryRun) {
    return { ok: true, dryRun: true, before, target };
  }

  log(`  description: ${JSON.stringify(before.slice(0, 40))} -> ${JSON.stringify(target.slice(0, 40))}`);
  await clearAndType(page, taInfo, target, { useInsertText: true });

  const detailsRect = await page.evaluate(() => {
    const W = window.innerWidth;
    const ta = [...document.querySelectorAll('textarea[aria-label="Description"], textarea[aria-label="说明"]')].find(
      e => e.getBoundingClientRect().left > W * 0.5
    );
    if (ta) {
      ta.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const hdr = [...document.querySelectorAll("div, h1, h2")].find(e => {
      const r = e.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.left > W * 0.5 &&
        /^(Details|详细信息|Info|信息)$/i.test((e.innerText || "").trim())
      );
    });
    if (!hdr) {
      if (ta) ta.blur();
      return null;
    }
    const r = hdr.getBoundingClientRect();
    return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 };
  });
  if (detailsRect) {
    await page.mouse.click(detailsRect.x, detailsRect.y);
  }
  await page.waitForTimeout(1400);

  const afterSnap = await readSidebarSnapshot(page);
  return {
    ok: true,
    changed: true,
    before,
    target,
    uiAfter: afterSnap.description,
  };
}

// ---------------------------------------------------------------------------
// 4. Rewrite EXIF + Re-upload pipeline (--rewrite-exif)
// ---------------------------------------------------------------------------

async function rewriteExifOnPhoto(
  page,
  key,
  { preMeta, dateEdit, locEdit, descEdit, opts, config, dryRun, log }
) {
  const scratchBase = config.thumbDir
    ? path.dirname(config.thumbDir)
    : path.join(os.tmpdir(), "gphotos_edit");
  const workDir = path.join(
    scratchBase,
    `gphotos_exif_${process.pid}_${Date.now().toString(36)}`
  );

  try {
    // 1. Determine current wall clock & page status (archived/favorited)
    const statusBefore = await inspectPhotoPageStatus(page);
    const current = wallClockFromRpc(preMeta);
    if (!current) {
      return {
        ok: false,
        code: "META_TS_MISSING",
        error: `无法通过 fDcn4b 读取照片当前时间戳 (${key})`,
      };
    }

    const wallTarget = computeTargetDateTime(current, {
      dateSpec: dateEdit?.dateSpec || null,
      timeSpec: dateEdit?.timeSpec || null,
      shiftMs: dateEdit?.shiftMs || null,
    });
    const locInfo = extractLocationInfoFromMeta(preMeta);
    const tzRes = resolveTargetTimezone(dateEdit || {}, locInfo, wallTarget, current.tzOffsetMs);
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

    // 2. Download original photo and inspect existing EXIF
    const dl = await downloadOriginal(page, key, {
      destDir: workDir,
      fallbackName: preMeta?.name || `${key}.jpg`,
      log,
    });
    const exifBefore = readExif(dl.filePath);

    const targetExifDt = `${target.year}:${pad2(target.month)}:${pad2(target.day)} ${pad2(target.hour24)}:${pad2(target.minute)}:${pad2(target.second || 0)}`;
    const exifMatchesDate = exifBefore.dateTimeOriginal === targetExifDt;
    const exifMatchesTz =
      target.tzOffsetMs == null || exifBefore.tzOffsetMs === target.tzOffsetMs;
    const gpMatchesDate =
      expectedEpochMs == null ||
      (preMeta?.ts != null && Math.abs(preMeta.ts - expectedEpochMs) < 60_000);
    const gpMatchesTz =
      target.tzOffsetMs == null || preMeta?.tzOffsetMs === target.tzOffsetMs;

    const needsRewrite =
      Boolean(opts.force) ||
      !exifMatchesDate ||
      !exifMatchesTz ||
      !gpMatchesDate ||
      !gpMatchesTz;

    // Compute target description
    const beforeDesc = preMeta?.description || "";
    let targetDesc = beforeDesc;
    if (descEdit) {
      if (descEdit.clear) targetDesc = "";
      else if (descEdit.append) targetDesc = beforeDesc ? `${beforeDesc}\n${descEdit.text}` : descEdit.text;
      else targetDesc = descEdit.text;
    }

    const preservePlan = {
      albums: preMeta?.albums || [],
      archived: statusBefore.archived,
      favorited: statusBefore.favorited,
      locationName: locEdit ? (locEdit.clear ? null : locEdit.query) : preMeta?.locationName || null,
      hasCameraGps: Boolean(preMeta?.hasCameraGps || exifBefore.hasGps),
      writeGps: Boolean(opts.writeGps),
      description: targetDesc,
      trashOldAfterVerify: !opts.keepOld,
    };

    if (!needsRewrite) {
      return {
        ok: true,
        changed: false,
        mode: "rewrite_exif",
        before: formatWallClock(current),
        target: formatWallClock(target),
        tzResolution: tzRes,
        exifBefore,
        note: "原图 EXIF 与 Google Photos 时间/时区均已一致（如需强制重传请加 --force）",
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        mode: "rewrite_exif",
        before: formatWallClock(current),
        target: formatWallClock(target),
        tzResolution: tzRes,
        download: {
          filename: dl.filename,
          size: dl.size,
          format: dl.detected.format,
          renamedExt: dl.renamedExt,
        },
        exifBefore,
        mismatch: {
          exifMatchesDate,
          exifMatchesTz,
          gpMatchesDate,
          gpMatchesTz,
        },
        preservePlan,
      };
    }

    // 3. Rewrite EXIF/XMP in-place with exiftool
    const gpsLat = preMeta?.lat ?? preMeta?.locationLat ?? null;
    const gpsLng = preMeta?.lng ?? preMeta?.locationLng ?? null;
    const exifWriteRes = writeExif(dl.filePath, {
      year: target.year,
      month: target.month,
      day: target.day,
      hour24: target.hour24,
      minute: target.minute,
      second: target.second || 0,
      tzOffsetMs: target.tzOffsetMs,
      description: targetDesc !== "" ? targetDesc : undefined,
      writeGps: Boolean(opts.writeGps),
      lat: gpsLat,
      lng: gpsLng,
    });
    const exifAfter = readExif(dl.filePath);
    log(
      `已重写 EXIF: DateTimeOriginal=${exifAfter.dateTimeOriginal}, OffsetTimeOriginal=${exifAfter.offsetTimeOriginal}`
    );

    if (
      exifAfter.dateTimeOriginal !== targetExifDt ||
      (target.tzOffsetMs != null && exifAfter.tzOffsetMs !== target.tzOffsetMs)
    ) {
      return {
        ok: false,
        code: "EXIF_WRITE_VERIFY_FAILED",
        exifBefore,
        exifAfter,
        exifWriteRes,
        error: "exiftool 写入后回读校验不一致，已中止上传（原图未受影响）",
      };
    }

    // 4. Upload modified file to Google Photos
    const up = await uploadFilesOnPage(page, [dl.filePath], { log });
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
    let newMeta = up.metas[0] || null;
    log(`新照片已上传: ${newKey} (name=${newMeta?.name}, ts=${newMeta?.ts}, tz=${newMeta?.tzOffsetMs})`);

    // 5. Belt-and-suspenders date/tz check on Google Photos side
    let fallbackDateEdit = null;
    const newTsOk =
      expectedEpochMs == null ||
      (newMeta?.ts != null && Math.abs(newMeta.ts - expectedEpochMs) < 60_000);
    const newTzOk =
      target.tzOffsetMs == null || newMeta?.tzOffsetMs === target.tzOffsetMs;

    if (!newTsOk || !newTzOk) {
      log(
        `Google Photos 上传解析偏差 (ts=${newMeta?.ts} vs ${expectedEpochMs}, tz=${newMeta?.tzOffsetMs} vs ${target.tzOffsetMs})，补充执行 UI 日期时区校准`
      );
      await openPhotoAndInfo(page, newKey, log);
      fallbackDateEdit = await editDateOnPage(
        page,
        {
          dateSpec: {
            year: target.year,
            month: target.month,
            day: target.day,
            hour24: target.hour24,
            minute: target.minute,
            second: target.second || 0,
            tzOffsetMs: target.tzOffsetMs,
          },
          timeSpec: null,
          tzSpec: target.tzOffsetMs != null ? { mode: "fixed", offsetMs: target.tzOffsetMs } : { mode: "keep" },
          shiftMs: null,
        },
        { preMeta: newMeta, dryRun: false, log }
      );
    }

    // 6. Restore / apply location, description, favorite on newKey
    let locationRestore = null;
    let descRestore = null;
    let favoriteRestored = false;

    const needRestoreLocation =
      Boolean(locEdit) ||
      (!newMeta?.locationName && !newMeta?.hasCameraGps && Boolean(preMeta?.locationName));
    const needRestoreDesc = targetDesc !== (newMeta?.description || "");

    if (needRestoreLocation || needRestoreDesc || statusBefore.favorited) {
      await openPhotoAndInfo(page, newKey, log);
      if (needRestoreLocation) {
        const effLocEdit = locEdit
          ? { ...locEdit, explicitPick: true }
          : {
              clear: false,
              query: preMeta.locationName,
              pick: 1,
              preferTokens: preMeta.locationHierarchy || [],
              explicitPick: false,
            };
        locationRestore = await editLocationOnPage(page, effLocEdit, { dryRun: false, log });
      }
      if (needRestoreDesc) {
        descRestore = await editDescriptionOnPage(
          page,
          { clear: targetDesc === "", text: targetDesc, append: false },
          { dryRun: false, log }
        );
      }
      if (statusBefore.favorited) {
        favoriteRestored = await favoritePhotoOnPage(page, log);
      }
    }

    // 7. Restore album memberships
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

    // 8. Restore archived state
    let archiveRestore = null;
    if (statusBefore.archived) {
      archiveRestore = await archivePhotoOnPage(page, newKey, log);
    }

    // 9. Final fDcn4b verification on newKey
    await page.waitForTimeout(800);
    const finalRpc = await metaAll(page, [newKey], { concurrency: 1, retries: 2, log });
    const finalMeta = finalRpc.byKey.get(newKey) || null;

    const finalTsOk =
      expectedEpochMs == null ||
      (finalMeta?.ts != null && Math.abs(finalMeta.ts - expectedEpochMs) < 60_000);
    const finalTzOk =
      target.tzOffsetMs == null || finalMeta?.tzOffsetMs === target.tzOffsetMs;
    const finalAlbumsOk = albumRestores.every(a => a.ok);
    const finalLocOk = !locationRestore || locationRestore.ok;
    const finalDescOk = !descRestore || descRestore.ok;
    const finalArchiveOk = !archiveRestore || archiveRestore.ok;

    const verifiedAll = Boolean(
      finalMeta && finalTsOk && finalTzOk && finalAlbumsOk && finalLocOk && finalDescOk && finalArchiveOk
    );

    // 10. Trash old photo ONLY when newKey is fully verified (unless --keep-old)
    let trashOldResult = null;
    if (!opts.keepOld) {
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
      ok: verifiedAll && (opts.keepOld || Boolean(trashOldResult?.ok)),
      changed: true,
      mode: "rewrite_exif",
      oldKey: key,
      newKey,
      before: formatWallClock(current),
      target: formatWallClock(target),
      tzResolution: tzRes,
      download: {
        filename: dl.filename,
        size: dl.size,
        format: dl.detected.format,
        renamedExt: dl.renamedExt,
      },
      exifBefore,
      exifAfter,
      fallbackDateEdit,
      locationRestore,
      descRestore,
      favoriteRestored,
      albumRestores,
      archiveRestore,
      verifiedMeta: finalMeta,
      checks: { finalTsOk, finalTzOk, finalAlbumsOk, finalLocOk, finalDescOk, finalArchiveOk },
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
  const rewriteExifMode = Boolean(opts.rewriteExif);
  const hasDate = Boolean(opts.date || opts.time || opts.tz || opts.shift);
  const hasLocation = Boolean(opts.location != null || opts.clearLocation);
  const hasDescription = Boolean(opts.description != null || opts.clearDescription);
  const autoLocationMode = Boolean(opts.autoLocation);
  const autoWindowHours = Number(
    opts.windowHours ?? opts.maxHours ?? config.locationBackfillMaxHours ?? 8
  );

  if (!hasDate && !hasLocation && !hasDescription && !rewriteExifMode && !autoLocationMode) {
    throw new Error(
      "edit requires at least one operation: --date/--time/--tz/--shift, --rewrite-exif, --location/--clear-location, --description/--clear-description, or --auto-location"
    );
  }

  // Up-front strict validation before touching any photo
  const dateEdit =
    hasDate || rewriteExifMode
      ? {
          dateSpec: opts.date ? parseDateSpec(opts.date) : null,
          timeSpec: opts.time ? parseTimeSpec(opts.time) : null,
          tzSpec: opts.tz ? parseTzSpec(opts.tz) : null,
          shiftMs: opts.shift ? parseShiftSpec(opts.shift) : null,
        }
      : null;

  const locEdit = hasLocation
    ? {
        clear: Boolean(opts.clearLocation),
        query: opts.location ?? null,
        pick: Number(opts.pick || 1),
        explicitPick: opts.pick != null,
      }
    : null;

  const descEdit = hasDescription
    ? {
        clear: Boolean(opts.clearDescription),
        text: opts.description ?? "",
        append: Boolean(opts.append),
      }
    : null;

  // Plan automatic location backfill up-front (one metadata pass + one feed harvest).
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
      log(
        `auto-location: 采集 ${span.isoFrom} ~ ${span.isoTo} 的 GPS 锚点照片…`
      );
      anchors = await collectLocationAnchors(page, span, { config, log });
      log(`auto-location: 找到 ${anchors.length} 个 GPS 锚点`);
    }
    autoPlan = planAutoLocation(targets, anchors, {
      windowHours: autoWindowHours,
      dryRun: config.dryRun,
      forceLocation: Boolean(opts.forceLocation),
    });
  }

  const results = [];
  for (const key of keys) {
    const itemResult = { key, ok: true };
    const planEntry = autoPlan ? autoPlan.byKey.get(key) || null : null;
    let effectiveLocEdit = locEdit;
    if (planEntry) {
      itemResult.autoLocation = { ...planEntry };
      if (planEntry.status === "ready") {
        effectiveLocEdit = {
          clear: false,
          query: planEntry.query,
          pick: 1,
          explicitPick: false,
        };
        itemResult.autoLocation.status = "pending";
      } else if (!hasDate && !hasDescription && !rewriteExifMode) {
        results.push(itemResult);
        continue;
      } else if (planEntry.status !== "skipped_has_gps") {
        results.push(itemResult);
        continue;
      }
    }
    try {
      await openPhotoAndInfo(page, key, log);

      // Snapshot pre-edit RPC metadata
      const preRpc = await metaAll(page, [key], { concurrency: 1, retries: 2, log }).catch(() => ({
        byKey: new Map(),
      }));
      let preMeta = preRpc.byKey.get(key) || null;
      if (preMeta) itemResult.name = preMeta.name;

      // Mode A: EXIF rewrite + re-upload pipeline
      if (rewriteExifMode) {
        const res = await rewriteExifOnPhoto(page, key, {
          preMeta,
          dateEdit,
          locEdit: effectiveLocEdit,
          descEdit,
          opts,
          config,
          dryRun: config.dryRun,
          log,
        });
        itemResult.rewriteExif = res;
        if (!res.ok) itemResult.ok = false;
        results.push(itemResult);
        continue;
      }

      // Mode B: In-place UI editing
      let anyChanged = false;

      // Edit location FIRST when combined with date edit, so auto-timezone uses the new location
      if (effectiveLocEdit) {
        const res = await editLocationOnPage(page, effectiveLocEdit, {
          dryRun: config.dryRun,
          log,
        });
        itemResult.location = res;
        if (itemResult.autoLocation?.status === "pending") {
          itemResult.autoLocation.status = res.ok ? "backfilled" : "error";
          if (!res.ok) itemResult.autoLocation.error = res.error || "location edit failed";
        }
        if (!res.ok) itemResult.ok = false;
        if (res.changed) {
          anyChanged = true;
          if (dateEdit && !config.dryRun) {
            await page.waitForTimeout(700);
            const refreshed = await metaAll(page, [key], { concurrency: 1, retries: 1, log }).catch(
              () => ({ byKey: new Map() })
            );
            preMeta = refreshed.byKey.get(key) || preMeta;
          }
        }
      }

      if (dateEdit) {
        const res = await editDateOnPage(page, dateEdit, {
          preMeta,
          dryRun: config.dryRun,
          log,
        });
        itemResult.date = res;
        if (!res.ok) itemResult.ok = false;
        if (res.changed) anyChanged = true;
      }

      if (descEdit) {
        const res = await editDescriptionOnPage(page, descEdit, { dryRun: config.dryRun, log });
        itemResult.description = res;
        if (!res.ok) itemResult.ok = false;
        if (res.changed) anyChanged = true;
      }

      // Post-edit fDcn4b RPC verification (when not dry-run and something changed)
      if (!config.dryRun && anyChanged) {
        await page.waitForTimeout(800);
        const postRpc = await metaAll(page, [key], { concurrency: 1, retries: 2, log }).catch(() => ({
          byKey: new Map(),
        }));
        const postMeta = postRpc.byKey.get(key) || null;
        if (postMeta) {
          itemResult.verifiedMeta = {
            ts: postMeta.ts,
            tzOffsetMs: postMeta.tzOffsetMs,
            locationName: postMeta.locationName,
            locationHierarchy: postMeta.locationHierarchy,
            locationLat: postMeta.locationLat,
            locationLng: postMeta.locationLng,
            description: postMeta.description,
          };
          if (itemResult.date?.changed && itemResult.date.expectedEpochMs != null && postMeta.ts != null) {
            const diffMs = Math.abs(postMeta.ts - itemResult.date.expectedEpochMs);
            const tzOk =
              itemResult.date.expectedTzOffsetMs == null ||
              postMeta.tzOffsetMs === itemResult.date.expectedTzOffsetMs;
            itemResult.date.verified = diffMs < 60_000 && tzOk;
            if (!itemResult.date.verified) {
              itemResult.date.ok = false;
              itemResult.date.warning = `fDcn4b 校验偏差 ${diffMs}ms / tz=${postMeta.tzOffsetMs}`;
              itemResult.ok = false;
            }
          }
          if (itemResult.description?.changed) {
            itemResult.description.verified = postMeta.description === itemResult.description.target;
            if (!itemResult.description.verified) {
              itemResult.description.ok = false;
              itemResult.description.warning = `fDcn4b 校验不匹配: got ${JSON.stringify(postMeta.description)}`;
              itemResult.ok = false;
            }
          }
          if (itemResult.location?.changed) {
            if (effectiveLocEdit?.clear) {
              itemResult.location.verified = !postMeta.locationName && !itemResult.location.uiAfter;
            } else {
              itemResult.location.verified = Boolean(postMeta.locationName || itemResult.location.uiAfter);
            }
            if (!itemResult.location.verified) {
              itemResult.location.ok = false;
              itemResult.location.warning = "fDcn4b 与界面均未确认新地点";
              itemResult.ok = false;
            }
          }
        }
      }
    } catch (err) {
      itemResult.ok = false;
      itemResult.error = String(err.message || err);
    }
    results.push(itemResult);
  }

  const succeeded = results.filter(r => r.ok).length;
  const failed = results.length - succeeded;

  return {
    mode: "edit",
    dryRun: config.dryRun,
    requested: {
      date: opts.date || null,
      time: opts.time || null,
      tz: opts.tz || null,
      shift: opts.shift || null,
      rewriteExif: rewriteExifMode,
      keepOld: rewriteExifMode ? Boolean(opts.keepOld) : null,
      writeGps: rewriteExifMode ? Boolean(opts.writeGps) : null,
      force: rewriteExifMode ? Boolean(opts.force) : null,
      location: opts.clearLocation ? "<CLEAR>" : opts.location ?? null,
      pick: hasLocation && !opts.clearLocation ? Number(opts.pick || 1) : null,
      description: opts.clearDescription ? "<CLEAR>" : opts.description ?? null,
      append: hasDescription ? Boolean(opts.append) : null,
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
            dryRun: config.dryRun,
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
