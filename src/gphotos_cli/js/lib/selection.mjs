import { labelDate } from "./config.mjs";
import {
  clearSelection,
  collectTiles,
  countSelected,
  getSelectedKeys,
  loadFeed,
  scrollGrid,
} from "./browser.mjs";

export { clearSelection, countSelected, getSelectedKeys };

export async function selectAllByKeys(
  page,
  keys,
  { stopBeforeTs = null, maxPasses = 200, maxSelect = Infinity, keepExisting = false } = {}
) {
  if (!keepExisting) {
    await clearSelection(page);
  }
  const remaining = new Set(keys);
  const selectedNow = new Set();
  await scrollGrid(page, -1e9);
  await page.waitForTimeout(1000);

  let stale = 0;
  let lastSeenTotal = 0;
  let atEnd = 0;
  const seenFeed = new Set();

  for (let pass = 0; pass < maxPasses && remaining.size && selectedNow.size < maxSelect; pass++) {
    const res = await page.evaluate(
      ({ remKeys, limit }) => {
        const remSet = new Set(remKeys);
        const hit = [];
        const visibleKeys = [];
        const visibleLabels = [];
        for (const a of document.querySelectorAll('a[href*="/photo/"]')) {
          const m = (a.getAttribute("href") || "").match(/\/photo\/([A-Za-z0-9_-]+)/);
          if (!m) continue;
          const key = m[1];
          visibleKeys.push(key);
          visibleLabels.push(a.getAttribute("aria-label") || "");
          if (!remSet.has(key)) continue;
          if (hit.length >= limit) continue;
          let p = a.parentElement;
          let depth = 0;
          let cb = null;
          while (p && depth < 4) {
            const cbs = p.querySelectorAll('[role="checkbox"]');
            if (cbs.length === 1) {
              cb = cbs[0];
              break;
            }
            p = p.parentElement;
            depth++;
          }
          if (!cb) continue;
          if (cb.getAttribute("aria-checked") !== "true") cb.click();
          hit.push(key);
        }
        return { hit, visibleKeys, visibleLabels };
      },
      {
        remKeys: [...remaining],
        limit: Number.isFinite(maxSelect) ? Math.max(0, maxSelect - selectedNow.size) : 500,
      }
    );

    for (const k of res.hit) {
      remaining.delete(k);
      selectedNow.add(k);
    }
    for (const k of res.visibleKeys) seenFeed.add(k);
    if (!remaining.size || selectedNow.size >= maxSelect) break;

    if (stopBeforeTs != null) {
      const dates = res.visibleLabels.map(labelDate).filter(Boolean);
      if (dates.length && Math.min(...dates) < stopBeforeTs) break;
    }

    const scrollInfo = await scrollGrid(page, 2200);
    if (seenFeed.size === lastSeenTotal) {
      if (scrollInfo && scrollInfo.top >= scrollInfo.height - scrollInfo.client - 400) {
        if (++atEnd >= 3) break;
      } else if (++stale >= 6) {
        break;
      }
    } else {
      stale = 0;
      atEnd = 0;
    }
    lastSeenTotal = seenFeed.size;
    await page.waitForTimeout(800);
  }
  return [...selectedNow];
}

// 选中态在滚动/重渲染后可能丢失，或残留非目标勾选：校验后必要时清空并重新勾选
export async function ensureSelected(page, keys, log = console.log) {
  const want = new Set(keys || []);
  const info = await getSelectedKeys(page);
  if (info && typeof info.totalChecked === "number") {
    const strayKeys = (info.selectedKeys || []).filter(k => !want.has(k));
    const matchedKeys = (info.selectedKeys || []).filter(k => want.has(k));
    const hasVisibleTiles = (info.visibleKeys || []).length > 0;
    if (strayKeys.length > 0) {
      log(`检测到 ${strayKeys.length} 个非目标残留选中项，清空后重新勾选目标照片`);
      await clearSelection(page);
      const again = await selectAllByKeys(page, keys, { keepExisting: true });
      log(`重新勾选 ${again.length}/${keys.length}`);
      return again.length;
    }
    if (info.totalChecked > 0 && (matchedKeys.length > 0 || !hasVisibleTiles)) {
      return info.totalChecked;
    }
    if (info.totalChecked > 0 && hasVisibleTiles && matchedKeys.length === 0) {
      log("当前页面已勾选照片均不在目标列表中，清空后重新勾选");
      await clearSelection(page);
    }
  } else {
    const n = await countSelected(page);
    if (n > 0) return n;
  }
  log("选中态丢失，重新勾选");
  const again = await selectAllByKeys(page, keys);
  log(`重新勾选 ${again.length}/${keys.length}`);
  return again.length;
}

export async function verifyGone(
  page,
  keys,
  oldestTargetTs,
  { maxScan = 400, maxPasses = 160, defaultDays = 3 } = {}
) {
  const want = new Set(keys);
  const stillFound = new Set();
  const seenFeed = new Set();
  const stopCutoff = (oldestTargetTs || Date.now() - defaultDays * 86400000) - 86400000;

  await loadFeed(page);

  let stale = 0;
  let lastFeedCount = 0;
  let atEnd = 0;
  for (let pass = 0; pass < maxPasses; pass++) {
    const tiles = await collectTiles(page);
    for (const t of tiles) {
      seenFeed.add(t.key);
      if (want.has(t.key)) stillFound.add(t.key);
    }
    if (seenFeed.size >= maxScan) break;

    const dates = tiles.map(t => labelDate(t.label)).filter(Boolean);
    const minVisible = dates.length ? Math.min(...dates) : Infinity;
    const scrollInfo = await scrollGrid(page, 2200);

    if (seenFeed.size === lastFeedCount) {
      if (scrollInfo && scrollInfo.top >= scrollInfo.height - scrollInfo.client - 400) {
        if (++atEnd >= 3) break;
      } else if (++stale >= 6) {
        break;
      }
    } else {
      stale = 0;
      atEnd = 0;
    }
    lastFeedCount = seenFeed.size;

    if (minVisible < stopCutoff) break;
    await page.waitForTimeout(800);
  }

  return {
    gone: keys.filter(k => !stillFound.has(k)).length,
    stillPresent: keys.filter(k => stillFound.has(k)),
  };
}
