import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  distanceToAnchor,
  fmtItem,
  isCameraLikeNoGps,
  labelDate,
  parseRatingFromAlbum,
} from "./lib/config.mjs";
import {
  detectPhotoPageState,
  ensureRpcReady,
  gotoWithRecovery,
  handleLoginRedirect,
  loadFeed,
  scanFeed,
  waitFor,
} from "./lib/browser.mjs";
import { AuthHandoffError } from "./lib/session.mjs";
import { getDownloadInfo, listAlbums, metaAll } from "./lib/rpc.mjs";
import {
  extractPhotoLocation,
  loadTripState,
  matchResidentArea,
  planLocationBackfill,
  planTripAssignments,
  saveTripState,
} from "./lib/trip.mjs";

function formatOffsetStr(tzOffsetMs) {
  if (!Number.isFinite(tzOffsetMs)) return null;
  const sign = tzOffsetMs >= 0 ? "+" : "-";
  const absMin = Math.round(Math.abs(tzOffsetMs) / 60000);
  const hh = String(Math.floor(absMin / 60)).padStart(2, "0");
  const mm = String(absMin % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function formatLocalWallClock(ts, tzOffsetMs) {
  if (!Number.isFinite(ts)) return null;
  const off = Number.isFinite(tzOffsetMs) ? tzOffsetMs : 8 * 3600 * 1000;
  const d = new Date(ts + off);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${y}-${mo}-${day} ${hh}:${mi}:${ss} ${formatOffsetStr(off)}`;
}

function highestRating(albums) {
  let best = null;
  for (const a of albums || []) {
    const r = parseRatingFromAlbum(a);
    if (r != null && (best == null || r > best)) best = r;
  }
  return best;
}

export async function runScan({ page, config, ignoredKeys, paths, log }) {
  const cutoff = Date.now() - config.days * 24 * 3600 * 1000;
  const backfillBufferMs = (config.locationBackfillMaxHours || 8) * 3600 * 1000;
  const anchorCutoff = cutoff - backfillBufferMs;

  await loadFeed(page);
  const tiles = await scanFeed(page, anchorCutoff, { maxScan: config.maxScan });

  if (tiles.length === 0) {
    throw new Error("主相册未扫描到任何照片 tile（页面结构可能已变化）");
  }
  const parsedCount = tiles.filter(t => labelDate(t.label) != null).length;
  if (parsedCount === 0) {
    throw new Error(`无法解析任何照片时间（界面可能非英文），示例: ${tiles[0].label}`);
  }

  const candWithBuffer = tiles.filter(t => {
    const d = labelDate(t.label);
    return d && d >= anchorCutoff;
  });
  const windowKeys = new Set(
    tiles
      .filter(t => {
        const d = labelDate(t.label);
        return d && d >= cutoff;
      })
      .map(t => t.key)
  );
  log(
    `扫描到 ${tiles.length} 张，窗口内 ${windowKeys.size} 张（最近 ${config.days} 天），含 ${config.locationBackfillMaxHours}h 锚点缓冲共 ${candWithBuffer.length} 张`
  );

  const [metaRes, existingAlbums] = await Promise.all([
    metaAll(
      page,
      candWithBuffer.map(t => t.key),
      { concurrency: config.concurrency, log }
    ),
    listAlbums(page).catch(e => {
      log(`拉取相册列表失败（行程规划降级）: ${String(e?.message || e)}`);
      return [];
    }),
  ]);
  const { byKey: metaMap, failed: metaFailed } = metaRes;
  log(`元数据: 成功 ${metaMap.size}/${candWithBuffer.length}，失败 ${metaFailed.length}，已有相册 ${existingAlbums.length} 个`);

  const allItems = candWithBuffer.map(t => ({
    key: t.key,
    label: t.label,
    ...(metaMap.get(t.key) || { err: "missing" }),
  }));

  const windowItems = allItems.filter(it => windowKeys.has(it.key));
  const metaErrors = windowItems.filter(x => x.err).map(x => ({ key: x.key, err: x.err }));
  if (windowItems.length > 0 && metaErrors.length === windowItems.length) {
    throw new Error(`fDcn4b 元数据全部失败（${metaErrors[0].err}），可能登录失效或 RPC 变更`);
  }

  // Compute 8h location backfill plan & Dimension 1 trip/daily/timeless assignments
  const backfillByKey = planLocationBackfill(windowItems, allItems, {
    maxHours: config.locationBackfillMaxHours,
  });
  const tripState = paths?.tripStatePath ? loadTripState(paths.tripStatePath) : null;
  const { assignments: tripByKey, finalStay } = planTripAssignments(
    windowItems,
    existingAlbums,
    {
      residentAreas: config.residentAreas,
      tripState,
      backfillByKey,
      dailyPrefix: config.dailyAlbumPrefix,
      timelessAlbum: config.timelessAlbum,
    }
  );

  for (const it of windowItems) {
    if (it.err) continue;
    const loc = extractPhotoLocation(it);
    it.dist =
      loc.lat != null
        ? distanceToAnchor(config.anchor, loc.lat, loc.lng)
        : null;
    const resMatch = matchResidentArea(loc, config.residentAreas);
    it.isResident = resMatch.isResident;
    it.residentArea = resMatch.areaName;

    it.rating = highestRating(it.albums);
    it.inLabAlbum = (it.albums || []).includes(config.album);
    it.inSelfieAlbum = (it.albums || []).includes(config.selfieAlbum);
    it.inFoodAlbum = (it.albums || []).includes(config.foodAlbum);
    it.inKeepTheme = (it.albums || []).some(a => config.keepTimelineAlbums.includes(a));
    it.inAlwaysKeepTheme = (it.albums || []).some(a =>
      config.alwaysKeepTimelineAlbums.includes(a)
    );
    it.inAlbum = (it.albums || []).some(a => config.managedAlbums.includes(a));
    it.ignored = ignoredKeys.has(it.key);
    it.locationBackfill = backfillByKey.get(it.key) || null;
    it.tripPlan = tripByKey.get(it.key) || null;
  }

  // 3D classification triage buckets:
  // - kept: in always-keep theme (📌封面) OR already rated (>= keepTimelineMinRating) AND in keep-timeline theme (📌肖像 / 📌风景)
  // - unarchived: already rated, NOT in always-keep theme, and does NOT qualify to stay on timeline
  // - pending: not in always-keep theme, not yet rated, and not ignored -> needs 3D classification
  const kept = windowItems.filter(
    x =>
      !x.err &&
      (x.inAlwaysKeepTheme ||
        (x.rating != null && x.inKeepTheme && x.rating >= config.keepTimelineMinRating))
  );
  const unarchived = windowItems.filter(
    x =>
      !x.err &&
      !x.inAlwaysKeepTheme &&
      x.rating != null &&
      !(x.inKeepTheme && x.rating >= config.keepTimelineMinRating)
  );
  const pendingAll = windowItems.filter(
    x => !x.err && !x.inAlwaysKeepTheme && x.rating == null && !x.ignored
  );
  const pending = config.limit > 0 ? pendingAll.slice(0, config.limit) : pendingAll;

  // Backwards-compatible legacy buckets (for callers that still inspect auto/gray/noGps)
  const auto = windowItems
    .filter(x => !x.err && !x.inAlbum && x.dist != null && x.dist <= config.radius)
    .slice(0, config.limit || undefined);
  const gray = windowItems
    .filter(
      x =>
        !x.err &&
        !x.inAlbum &&
        !x.ignored &&
        x.dist != null &&
        x.dist > config.radius &&
        x.dist <= config.grayRadius
    )
    .slice(0, 15);
  const noGps = windowItems
    .filter(
      x => !x.err && !x.inAlbum && !x.ignored && x.dist == null && isCameraLikeNoGps(x.name)
    )
    .slice(0, 10);
  const alreadyInAlbumUnarchived = unarchived.length
    ? unarchived
    : windowItems.filter(
        x => !x.err && (x.inLabAlbum || (x.inAlbum && x.dist != null && x.dist <= config.radius))
      );

  const locationBackfillCandidates = pending
    .filter(x => x.locationBackfill?.status === "backfill")
    .map(x => ({
      key: x.key,
      name: x.name,
      ...x.locationBackfill,
    }));

  return {
    mode: "scan",
    days: config.days,
    radius: config.radius,
    grayRadius: config.grayRadius,
    keepTimelineAlbums: config.keepTimelineAlbums,
    alwaysKeepTimelineAlbums: config.alwaysKeepTimelineAlbums,
    keepTimelineMinRating: config.keepTimelineMinRating,
    residentAreas: config.residentAreas.map(a => (typeof a === "string" ? a : a.name)),
    dailyAlbumPrefix: config.dailyAlbumPrefix,
    timelessAlbum: config.timelessAlbum,
    locationBackfillMaxHours: config.locationBackfillMaxHours,
    scanned: tiles.length,
    windowed: windowItems.length,
    metaErrors: metaErrors.length,
    tripState,
    projectedStay: finalStay,
    pendingTotal: pendingAll.length,
    pending: pending.map(fmtItem),
    unarchived: unarchived.map(fmtItem),
    kept: kept.map(fmtItem),
    locationBackfillCandidates,
    // Legacy compatibility fields
    album: config.album,
    selfieAlbum: config.selfieAlbum,
    foodAlbum: config.foodAlbum,
    auto: auto.map(fmtItem),
    gray: gray.map(fmtItem),
    noGps: noGps.map(fmtItem),
    alreadyInAlbumUnarchived: alreadyInAlbumUnarchived.map(fmtItem),
  };
}

export async function runMetadata({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) throw new Error("metadata requires at least one mediaKey");
  const metaOpts = config.extra?.metadata || {};
  const includeDownloadInfo =
    metaOpts.withDownloadInfo !== undefined
      ? Boolean(metaOpts.withDownloadInfo)
      : keys.length <= 15;

  await ensureRpcReady(page, { log });
  const { byKey, failed } = await metaAll(page, keys, {
    concurrency: config.concurrency,
    log,
  });

  const items = [];
  for (const key of keys) {
    const r = byKey.get(key);
    if (!r) {
      items.push({ key, ok: false, error: "fDcn4b metadata fetch failed" });
      continue;
    }
    const loc = extractPhotoLocation(r);
    const resMatch = matchResidentArea(loc, config.residentAreas);
    const dist =
      loc.lat != null
        ? distanceToAnchor(config.anchor, loc.lat, loc.lng)
        : null;
    const rating = highestRating(r.albums);

    let dlInfo = null;
    if (includeDownloadInfo) {
      const info = await getDownloadInfo(page, key);
      if (info && !info.err) {
        dlInfo = {
          width: info.width,
          height: info.height,
          uploadedMs: info.uploadedMs,
          uploadedWhen: info.uploadedMs ? new Date(info.uploadedMs).toISOString() : null,
          hasDownloadUrl: Boolean(info.downloadUrl),
        };
      }
    }

    items.push({
      key,
      ok: true,
      name: r.name,
      description: r.description,
      ts: r.ts,
      when: r.ts ? new Date(r.ts).toISOString() : null,
      localTime: formatLocalWallClock(r.ts, r.tzOffsetMs),
      tzOffsetMs: r.tzOffsetMs,
      tzOffset: formatOffsetStr(r.tzOffsetMs),
      lat: r.lat,
      lng: r.lng,
      hasCameraGps: r.hasCameraGps,
      locationName: r.locationName,
      locationHierarchy: r.locationHierarchy,
      locationLat: r.locationLat,
      locationLng: r.locationLng,
      dist,
      isResident: resMatch.isResident,
      residentArea: resMatch.areaName,
      residentMatchedBy: resMatch.matchedBy,
      albums: r.albums || [],
      rating,
      inKeepTimelineAlbum: (r.albums || []).some(
        a => config.keepTimelineAlbums.includes(a) || config.alwaysKeepTimelineAlbums.includes(a)
      ),
      inAlwaysKeepTimelineAlbum: (r.albums || []).some(a =>
        config.alwaysKeepTimelineAlbums.includes(a)
      ),
      ...(dlInfo ? { media: dlInfo } : {}),
    });
  }

  return {
    mode: "metadata",
    requested: keys.length,
    succeeded: items.filter(x => x.ok).length,
    failed,
    items,
  };
}

export async function runTripState({ config, paths }) {
  const opts = config.extra?.trip || {};
  const action = opts.action || "show";
  const filePath = paths.tripStatePath;

  if (action === "show") {
    return {
      mode: "trip_state",
      action: "show",
      path: filePath,
      state: loadTripState(filePath),
    };
  }

  if (action === "clear") {
    if (existsSync(filePath)) unlinkSync(filePath);
    return {
      mode: "trip_state",
      action: "clear",
      path: filePath,
      state: null,
    };
  }

  if (action === "set") {
    const isResident = Boolean(opts.resident);
    const placeLabel = isResident
      ? opts.place || config.dailyAlbumPrefix
      : String(opts.place || "").trim();
    if (!placeLabel) {
      throw new Error("trip set requires --place <name> (or --resident)");
    }
    const startDate = String(opts.start || "").trim();
    if (!/^\d{4}\.\d{2}\.\d{2}$/.test(startDate)) {
      throw new Error(`trip set requires --start YYYY.MM.DD, got ${JSON.stringify(startDate)}`);
    }
    const albumTitle = opts.album || `${placeLabel}-${startDate}`;
    const stay = {
      isResident,
      placeKey: isResident ? "__RESIDENT__" : `place:${placeLabel.toLowerCase()}`,
      placeLabel,
      startDate,
      albumTitle,
    };
    const saved = saveTripState(filePath, stay);
    return {
      mode: "trip_state",
      action: "set",
      path: filePath,
      state: saved,
    };
  }

  throw new Error(`unknown trip action: ${action}`);
}

export async function runThumbs({ page, config, log = console.log }) {
  const maxCount = config.limit > 0 ? config.limit : 20;
  const targetKeys = config.keys.slice(0, maxCount);
  if (!targetKeys.length) throw new Error("thumbs requires non-empty keys");
  mkdirSync(config.thumbDir, { recursive: true });

  const saved = [];
  const failed = [];
  for (const key of targetKeys) {
    try {
      await gotoWithRecovery(
        page,
        `https://photos.google.com/photo/${encodeURIComponent(key)}`,
        { waitUntil: "domcontentloaded", timeout: 30000, log }
      );
      await waitFor(
        page,
        async () => {
          const pageState = await detectPhotoPageState(page);
          if (pageState === "LOGIN") {
            await handleLoginRedirect(page, log);
          }
          if (pageState === "NOT_FOUND") {
            throw new Error(`照片不存在或无权访问: ${key}`);
          }
          const info = await page.evaluate(() => {
            const imgs = [...document.querySelectorAll("img")].filter(
              im =>
                im.complete &&
                im.getBoundingClientRect().width > 120 &&
                (im.src.includes("googleusercontent.com") || im.naturalWidth > 200)
            );
            const big = imgs.sort(
              (a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width
            )[0];
            if (big && big.src.includes("usercontent.google.com")) {
              const hi = big.src.replace(/=w\d+(-h\d+)?/, "=w1600");
              if (hi !== big.src && !big.dataset.hiTried) {
                big.dataset.hiTried = "1";
                big.src = hi;
              }
            }
            return {
              url: location.href,
              ok: imgs.length > 0,
              nw: big ? big.naturalWidth : 0,
            };
          });
          if (/accounts\.google\.com/i.test(info.url)) {
            await handleLoginRedirect(page, log);
          }
          return info.ok;
        },
        { timeoutMs: 12000, intervalMs: 350, desc: `photo ${key} render` }
      );
      const outPath = join(config.thumbDir, `${key}.png`);
      await page.screenshot({ path: outPath });
      saved.push({ key, path: outPath });
    } catch (e) {
      if (e instanceof AuthHandoffError || e?.name === "AuthHandoffError") throw e;
      failed.push({ key, err: String(e.message || e) });
    }
  }

  return { mode: "thumbs", saved, failed };
}
