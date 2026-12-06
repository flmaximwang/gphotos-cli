import { loadFeed } from "./lib/browser.mjs";
import {
  addItemsToAlbumRpc,
  collectAllAlbumDedupKeys,
  createAlbumWithItems,
  listAlbumItems,
  listAlbums,
  listLibraryItems,
  metaAll,
} from "./lib/rpc.mjs";
import { archiveSelected } from "./lib/album.mjs";
import { ensureSelected, selectAllByKeys, verifyGone } from "./lib/selection.mjs";

export function parseDateBound(str, endOfDay = false) {
  const s = String(str || "").trim();
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) {
    throw new Error(`日期格式无效：${str}（需要 YYYY-MM-DD）`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0));
  if (
    !Number.isFinite(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new Error(`不存在的日期：${str}`);
  }
  return dt.getTime();
}

export function chunkArray(arr, size = 50) {
  const step = Math.max(1, Number(size) || 50);
  const out = [];
  for (let i = 0; i < arr.length; i += step) {
    out.push(arr.slice(i, i + step));
  }
  return out;
}

export function filterUnclassifiedCandidates(
  items,
  inAlbumDedupSet,
  { days = 0, sinceMs = null, untilMs = null, nowMs = Date.now() } = {}
) {
  const byKey = new Map();
  for (const it of items) {
    if (!it || !it.key) continue;
    const prev = byKey.get(it.key);
    // Prefer non-archived entry if a key somehow appears twice
    if (!prev || (prev.archived && !it.archived)) {
      byKey.set(it.key, it);
    }
  }

  const daysCutoff = days > 0 ? nowMs - days * 86400000 : null;
  const out = [];
  for (const it of byKey.values()) {
    if (it.dedupKey && inAlbumDedupSet.has(it.dedupKey)) continue;
    if (daysCutoff != null && (it.ts == null || it.ts < daysCutoff)) continue;
    if (sinceMs != null && (it.ts == null || it.ts < sinceMs)) continue;
    if (untilMs != null && (it.ts == null || it.ts > untilMs)) continue;
    out.push(it);
  }

  out.sort((a, b) => (b.ts || 0) - (a.ts || 0) || a.key.localeCompare(b.key));
  return out;
}

export function summarizeByYear(items) {
  const counts = {};
  for (const it of items) {
    const y = it.ts ? String(new Date(it.ts).getUTCFullYear()) : "unknown";
    counts[y] = (counts[y] || 0) + 1;
  }
  const ordered = {};
  for (const k of Object.keys(counts).sort((a, b) => b.localeCompare(a))) {
    ordered[k] = counts[k];
  }
  return ordered;
}

export function computeTargetOverlap(dedupByAlbumKey, targetAlbumKey) {
  if (!targetAlbumKey || !dedupByAlbumKey.has(targetAlbumKey)) return 0;
  const targetSet = dedupByAlbumKey.get(targetAlbumKey);
  if (!targetSet || !targetSet.size) return 0;
  const otherSet = new Set();
  for (const [k, set] of dedupByAlbumKey.entries()) {
    if (k === targetAlbumKey) continue;
    for (const d of set) otherSet.add(d);
  }
  let overlap = 0;
  for (const d of targetSet) {
    if (otherSet.has(d)) overlap++;
  }
  return overlap;
}

export async function runUnclassified({ page, config, log }) {
  const opts = config.extra?.unclassified || {};
  const targetAlbum = String(opts.album || config.unclassifiedAlbum || "❓未归档").trim();
  if (!targetAlbum) throw new Error("unclassified requires non-empty target album name");

  const dryRun = Boolean(config.dryRun || opts.dryRun);
  const limit = Math.max(0, Number(opts.limit ?? config.limit ?? 0) || 0);
  const days = Math.max(0, Number(opts.days ?? 0) || 0);
  const sinceMs = opts.since ? parseDateBound(opts.since, false) : null;
  const untilMs = opts.until ? parseDateBound(opts.until, true) : null;
  if (sinceMs != null && untilMs != null && sinceMs > untilMs) {
    throw new Error(`--since (${opts.since}) 不能晚于 --until (${opts.until})`);
  }
  const mainOnly = Boolean(opts.mainOnly);
  const archivedOnly = Boolean(opts.archivedOnly);
  if (mainOnly && archivedOnly) {
    throw new Error("--main-only 与 --archived-only 不能同时指定");
  }
  const skipMeta = Boolean(opts.skipMeta);
  const batchSize = Math.max(1, Math.min(100, Number(opts.batchSize || 50) || 50));
  const archiveAfter = Boolean(opts.archive);

  await loadFeed(page);

  log("正在拉取全部相册列表 (Z5xsfc)...");
  const albums = await listAlbums(page);
  const matchingTargets = albums.filter(a => a.title === targetAlbum);
  if (matchingTargets.length > 1) {
    log(`警告：发现 ${matchingTargets.length} 个同名相册 "${targetAlbum}"，选用照片数最多的一个`);
  }
  const existingTarget = matchingTargets.length
    ? matchingTargets.slice().sort((a, b) => (b.count || 0) - (a.count || 0))[0]
    : null;
  log(
    `共发现 ${albums.length} 个相册；目标相册 "${targetAlbum}" ` +
      (existingTarget ? `已存在 (${existingTarget.key}, 约 ${existingTarget.count ?? "?"} 张)` : "尚不存在")
  );

  log("正在拉取所有相册成员 dedupKey (snAcKc)...");
  const { dedupSet, dedupByAlbumKey, totalItems: albumItemsTotal, failedAlbums } =
    await collectAllAlbumDedupKeys(page, albums, {
      chunkSize: 6,
      concurrency: config.concurrency,
      retries: 2,
      log,
    });
  if (failedAlbums.length > 0) {
    throw new Error(
      `有 ${failedAlbums.length} 个相册未能读取完整成员，已中止以防误判：` +
        failedAlbums.map(a => `${a.title || a.key} (${a.err})`).join("; ")
    );
  }
  log(`相册成员收集完成：${albumItemsTotal} 条记录 / ${dedupSet.size} 个唯一 dedupKey`);

  const targetAlbumCurrentCount = existingTarget ? (dedupByAlbumKey.get(existingTarget.key)?.size ?? 0) : 0;
  const targetAlbumAlsoInOtherAlbums = existingTarget
    ? computeTargetOverlap(dedupByAlbumKey, existingTarget.key)
    : 0;

  let mainItems = [];
  let archivedItems = [];
  if (!archivedOnly) {
    log("正在拉取主时间线全部照片 (lcxiM)...");
    mainItems = await listLibraryItems(page, { archived: false });
  }
  if (!mainOnly) {
    log("正在拉取已归档照片 (lcxiM archive)...");
    archivedItems = await listLibraryItems(page, { archived: true });
  }
  log(`媒体库拉取完成：主时间线 ${mainItems.length} 张，已归档 ${archivedItems.length} 张`);

  const rawCandidates = filterUnclassifiedCandidates([...mainItems, ...archivedItems], dedupSet, {
    days,
    sinceMs,
    untilMs,
  });
  log(`RPC 差集初筛出未入册候选 ${rawCandidates.length} 张`);

  let verifiedCandidates = [];
  let skippedViaMeta = 0;
  let metaFailed = 0;

  if (skipMeta) {
    verifiedCandidates = rawCandidates.map(it => ({
      ...it,
      name: null,
      locationName: null,
      metaVerified: false,
    }));
  } else if (rawCandidates.length > 0) {
    // Verify via fDcn4b to catch any shared-album membership outside Z5xsfc and capture filenames.
    // When --limit is set and dryRun is false, we can stop once we have enough verified items;
    // in dryRun with --limit, we also stop once we reach limit for fast preview.
    const metaBatchSize = 24;
    for (let i = 0; i < rawCandidates.length; i += metaBatchSize) {
      const slice = rawCandidates.slice(i, i + metaBatchSize);
      const { byKey, failed } = await metaAll(
        page,
        slice.map(x => x.key),
        { chunkSize: 8, retries: 2, concurrency: config.concurrency, log }
      );
      metaFailed += failed.length;
      for (const it of slice) {
        const m = byKey.get(it.key);
        if (m && Array.isArray(m.albums) && m.albums.length > 0) {
          skippedViaMeta++;
          continue;
        }
        verifiedCandidates.push({
          ...it,
          name: m?.name || null,
          locationName: m?.locationName || null,
          metaVerified: Boolean(m && !m.err),
        });
      }
      if (limit > 0 && verifiedCandidates.length >= limit) break;
    }
    log(
      `fDcn4b 复核完成：确认未入册 ${verifiedCandidates.length} 张` +
        (skippedViaMeta ? `，排除共享相册/已入册 ${skippedViaMeta} 张` : "") +
        (metaFailed ? `，meta 失败 ${metaFailed} 张` : "")
    );
  }

  const targets = limit > 0 ? verifiedCandidates.slice(0, limit) : verifiedCandidates;
  const foundMain = verifiedCandidates.filter(x => !x.archived).length;
  const foundArchived = verifiedCandidates.filter(x => x.archived).length;

  const fmtOut = x => ({
    key: x.key,
    name: x.name || null,
    when: x.ts ? new Date(x.ts).toISOString() : null,
    archived: Boolean(x.archived),
  });

  if (dryRun || targets.length === 0) {
    log(dryRun ? "dry-run：只统计不写入相册" : "没有需要加入目标相册的未入册照片");
    return {
      mode: "unclassified",
      dryRun,
      targetAlbum,
      targetAlbumKey: existingTarget?.key || null,
      targetAlbumExists: Boolean(existingTarget),
      targetAlbumCurrentCount,
      targetAlbumAlsoInOtherAlbums,
      albumsScanned: albums.length,
      libraryScanned: { main: mainItems.length, archived: archivedItems.length },
      rawCandidateCount: rawCandidates.length,
      foundTotal: verifiedCandidates.length,
      foundMain,
      foundArchived,
      skippedViaMeta,
      metaFailed,
      byYear: summarizeByYear(targets),
      selectedForAdd: targets.length,
      addedCount: 0,
      verifiedCount: 0,
      missingKeys: [],
      items: targets.map(fmtOut),
    };
  }

  // Execute: create album if missing (using first batch via E1Cajb), then append remaining batches
  let albumKey = existingTarget?.key || null;
  let createdAlbum = false;
  const batches = chunkArray(targets, batchSize);
  const failedBatches = [];
  let addedAttempted = 0;

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batch = batches[bIdx];
    const batchKeys = batch.map(x => x.key);
    let ok = false;
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if (!albumKey) {
          log(`批次 ${bIdx + 1}/${batches.length}：创建相册 "${targetAlbum}" 并加入 ${batchKeys.length} 张`);
          const created = await createAlbumWithItems(page, targetAlbum, batchKeys);
          albumKey = created.albumKey;
          createdAlbum = true;
          log(`已创建相册 "${targetAlbum}" -> ${albumKey}`);
        } else {
          log(`批次 ${bIdx + 1}/${batches.length}：向 "${targetAlbum}" (${albumKey}) 加入 ${batchKeys.length} 张`);
          await addItemsToAlbumRpc(page, albumKey, batchKeys);
        }
        ok = true;
        addedAttempted += batchKeys.length;
        break;
      } catch (e) {
        lastErr = String(e.message || e);
        log(`批次 ${bIdx + 1}/${batches.length} 失败 (尝试 ${attempt}/2): ${lastErr}`);
        if (attempt < 2) await page.waitForTimeout(1000);
      }
    }
    if (!ok) {
      failedBatches.push({ batch: bIdx + 1, count: batchKeys.length, err: lastErr, keys: batchKeys });
      // If initial album creation itself failed, abort remaining batches
      if (!albumKey) break;
    }
    if (bIdx + 1 < batches.length) {
      await page.waitForTimeout(300);
    }
  }

  // Post-write verification via snAcKc on targetAlbumKey
  let afterAlbumCount = targetAlbumCurrentCount;
  let verifiedKeys = [];
  let missingKeys = targets.map(x => x.key);
  if (albumKey) {
    for (let vAttempt = 1; vAttempt <= 2; vAttempt++) {
      const after = await listAlbumItems(page, albumKey);
      afterAlbumCount = after.items.length;
      const afterDedup = new Set(after.items.map(x => x.dedupKey).filter(Boolean));
      const confirmed = [];
      const missing = [];
      for (const it of targets) {
        if (it.dedupKey && afterDedup.has(it.dedupKey)) {
          confirmed.push(it.key);
        } else {
          missing.push(it.key);
        }
      }
      verifiedKeys = confirmed;
      missingKeys = missing;
      if (missingKeys.length === 0) break;
      if (vAttempt < 2) await page.waitForTimeout(1500);
    }

    // Fallback fDcn4b check for any targets without dedupKey or still missing
    if (missingKeys.length > 0 && missingKeys.length <= 50) {
      const { byKey } = await metaAll(page, missingKeys, {
        chunkSize: 8,
        retries: 1,
        concurrency: config.concurrency,
        log,
      });
      const stillMissing = [];
      for (const k of missingKeys) {
        const m = byKey.get(k);
        if (m && (m.albums || []).includes(targetAlbum)) {
          verifiedKeys.push(k);
        } else {
          stillMissing.push(k);
        }
      }
      missingKeys = stillMissing;
    }
    log(`写入校验完成：${verifiedKeys.length}/${targets.length} 张已确认在 "${targetAlbum}" 中（相册现共 ${afterAlbumCount} 张）`);
  }

  // Optional --archive (off by default): only archive verified non-archived main-timeline photos
  let archivedResult = null;
  if (archiveAfter && verifiedKeys.length > 0) {
    const verifiedSet = new Set(verifiedKeys);
    const mainToArchive = targets.filter(x => !x.archived && verifiedSet.has(x.key));
    if (mainToArchive.length > 0) {
      log(`--archive 已启用：准备归档 ${mainToArchive.length} 张主时间线照片`);
      await loadFeed(page);
      const archiveKeys = mainToArchive.map(x => x.key);
      const selected = await selectAllByKeys(page, archiveKeys);
      if (selected.length > 0) {
        await ensureSelected(page, archiveKeys, log);
        await archiveSelected(page, log);
        const tsList = mainToArchive.map(x => x.ts).filter(Boolean);
        const oldestTs = tsList.length ? Math.min(...tsList) : Date.now() - 365 * 86400000;
        archivedResult = await verifyGone(page, selected, oldestTs, {
          maxScan: Math.max(config.maxScan, selected.length + 200),
          defaultDays: config.days,
        });
      }
    }
  }

  return {
    mode: "unclassified",
    dryRun: false,
    targetAlbum,
    targetAlbumKey: albumKey,
    createdAlbum,
    targetAlbumItemCountAfter: afterAlbumCount,
    targetAlbumAlsoInOtherAlbums,
    albumsScanned: albums.length,
    libraryScanned: { main: mainItems.length, archived: archivedItems.length },
    rawCandidateCount: rawCandidates.length,
    foundTotal: verifiedCandidates.length,
    foundMain,
    foundArchived,
    skippedViaMeta,
    metaFailed,
    byYear: summarizeByYear(targets),
    selectedForAdd: targets.length,
    addedAttempted,
    verifiedCount: verifiedKeys.length,
    missingKeys,
    failedBatches,
    archivedResult,
    items: targets.map(fmtOut),
  };
}
