import { clearSelection, dismissOverlays, waitFor } from "./browser.mjs";
import {
  addItemsToAlbumRpc,
  createAlbumWithItems,
  listAlbumItems,
  listAlbums,
  metaAll,
  removeItemsFromAlbumRpc,
} from "./rpc.mjs";
import { countSelected } from "./selection.mjs";

/**
 * Pure helper: choose the canonical album when matching by exact title.
 * If multiple albums share the same title, picks the one with the largest item count
 * so callers never create a duplicate album.
 */
export function pickExistingAlbumByTitle(albums, targetTitle) {
  const title = String(targetTitle || "").trim();
  const matches = (albums || []).filter(a => a && a.title === title);
  if (!matches.length) return { chosen: null, matches: [] };
  const sorted = [...matches].sort(
    (a, b) => (b.count || 0) - (a.count || 0) || String(a.key).localeCompare(String(b.key))
  );
  return { chosen: sorted[0], matches: sorted };
}

/**
 * Ensure the target album exists (creating it via E1Cajb if missing) and add mediaKeys via RPC.
 * Checks Z5xsfc first so an existing album is ALWAYS reused and duplicate albums are never created.
 */
export async function ensureAlbumAndAddKeys(
  page,
  targetTitle,
  keys,
  { batchSize = 50, createIfMissing = true, log = console.log } = {}
) {
  const title = String(targetTitle || "").trim();
  if (!title) throw new Error("ensureAlbumAndAddKeys requires non-empty targetTitle");
  const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
  if (!uniqueKeys.length) {
    return {
      albumTitle: title,
      albumKey: null,
      created: false,
      duplicateMatches: 0,
      requestedCount: 0,
      addedCount: 0,
      batches: 0,
      failedBatches: [],
    };
  }

  const albums = await listAlbums(page);
  const { chosen, matches } = pickExistingAlbumByTitle(albums, title);
  if (matches.length > 1) {
    log(
      `警告：发现 ${matches.length} 个同名相册 "${title}"，选用照片数最多的一个 (${chosen.key}, ${chosen.count ?? "?"} 张)，不会重复新建`
    );
  }

  if (!chosen && !createIfMissing) {
    throw new Error(`目标相册不存在: "${title}"`);
  }

  const step = Math.max(1, Math.min(100, Number(batchSize) || 50));
  const batches = [];
  for (let i = 0; i < uniqueKeys.length; i += step) {
    batches.push(uniqueKeys.slice(i, i + step));
  }

  let albumKey = chosen?.key || null;
  let created = false;
  let addedCount = 0;
  const failedBatches = [];

  for (let idx = 0; idx < batches.length; idx++) {
    const batch = batches[idx];
    let ok = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!albumKey) {
          log(`相册 "${title}" 不存在，自动新建并加入 ${batch.length} 张照片`);
          const res = await createAlbumWithItems(page, title, batch);
          albumKey = res.albumKey;
          created = true;
          log(`已新建相册 "${title}" -> ${albumKey}`);
        } else {
          await addItemsToAlbumRpc(page, albumKey, batch);
        }
        ok = true;
        addedCount += batch.length;
        break;
      } catch (e) {
        lastErr = String(e.message || e);
        log(`相册 "${title}" 批次 ${idx + 1}/${batches.length} 第 ${attempt + 1} 次失败: ${lastErr}`);
        await page.waitForTimeout(800);
      }
    }
    if (!ok) {
      failedBatches.push({ batchIndex: idx + 1, keys: batch, error: lastErr });
    }
    if (idx + 1 < batches.length) await page.waitForTimeout(300);
  }

  if (!albumKey) {
    throw new Error(`创建相册 "${title}" 失败: ${failedBatches[0]?.error || "unknown error"}`);
  }

  return {
    albumTitle: title,
    albumKey,
    created,
    duplicateMatches: matches.length,
    requestedCount: uniqueKeys.length,
    addedCount,
    batches: batches.length,
    failedBatches,
  };
}

const findAddBtn = () => {
  const cands = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')];
  return cands.find(e => /add to album/i.test(e.getAttribute("aria-label") || "")) || null;
};

const ADD_BTN_DECL = `const findAddBtn = ${findAddBtn.toString()};`;
const ADD_BTN = `(() => { ${ADD_BTN_DECL} return !!findAddBtn(); })()`;

export async function addSelectedToAlbum(page, target, log = console.log) {
  // 有残留对话框/菜单才关闭：无弹窗时避免多余 Escape 清空选中态
  const ov = await dismissOverlays(page);
  if (ov?.hadOverlay) {
    await page.waitForTimeout(300);
  }

  await waitFor(page, () => page.evaluate(ADD_BTN), {
    timeoutMs: 20000,
    desc: "add-to-album button",
  });
  await page.evaluate(
    `(() => { ${ADD_BTN_DECL} const b = findAddBtn(); if (!b) return false; b.click(); return true; })()`
  );

  // 新版按钮可能直接打开相册选择器；旧版则是先弹菜单再点 "Album"
  try {
    await waitFor(
      page,
      () =>
        page.evaluate(() => {
          if (document.querySelector('[role="dialog"]')) return true;
          const li = [...document.querySelectorAll('li, [role="menuitem"]')].find(
            e => (e.innerText || "").trim() === "Album"
          );
          if (!li) return false;
          li.click();
          return true;
        }),
      { timeoutMs: 10000, desc: "Album menu entry / picker" }
    );
  } catch {
    log("未出现相册菜单项，继续等待选择器");
  }

  // 相册选择器：列表可能长时间停在 "Loading..."，先等对话框，再用搜索框过滤加速
  await waitFor(
    page,
    () => page.evaluate(() => !!document.querySelector('[role="dialog"]')),
    { timeoutMs: 20000, desc: "album dialog" }
  );

  const kw = target.replace(/[^\p{L}\p{N}]/gu, "") || target;
  await page.evaluate(() => {
    const i = document.querySelector('[role="dialog"] input');
    if (i) i.focus();
  });
  if (kw && kw !== target) await page.keyboard.type(kw, { delay: 90 });

  const findAlbumInPicker = `(() => {
    const album = ${JSON.stringify(target)};
    const el = [...document.querySelectorAll('[role="dialog"] [aria-label]')].find(e => {
      const al = e.getAttribute("aria-label") || "";
      return al.startsWith(album) && /\\b\\d+\\s+items?\\b/i.test(al);
    });
    if (!el) return null;
    el.click();
    return el.getAttribute("aria-label");
  })()`;

  let picked = null;
  try {
    picked = await waitFor(page, () => page.evaluate(findAlbumInPicker), {
      timeoutMs: 20000,
      desc: `album "${target}" in picker`,
    });
  } catch {
    log("按关键词过滤未命中，回退到完整列表");
    await page.evaluate(() => {
      const c = [...document.querySelectorAll('[role="dialog"] [aria-label="Clear search"]')][0];
      if (c) c.click();
    });
    picked = await waitFor(page, () => page.evaluate(findAlbumInPicker), {
      timeoutMs: 25000,
      desc: `album "${target}" in picker (full list)`,
    });
  }

  try {
    await waitFor(page, async () => (await countSelected(page)) === 0, {
      timeoutMs: 8000,
      intervalMs: 400,
      desc: "selection clear after add to album",
    });
  } catch {
    const remaining = await countSelected(page);
    if (remaining > 0) {
      log(`警告：加入相册后仍有 ${remaining} 项保持选中，强制清理选中态`);
      await clearSelection(page);
    }
  }
  await page.waitForTimeout(1000);
  return picked;
}

export async function verifyInAlbum(
  page,
  keys,
  target,
  { concurrency = 5, log = console.log } = {}
) {
  const confirmed = new Set();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const pending = keys.filter(k => !confirmed.has(k));
    if (!pending.length) break;
    const { byKey } = await metaAll(page, pending, {
      chunkSize: 8,
      retries: 1,
      concurrency,
      log,
    });
    for (const k of pending) {
      const r = byKey.get(k);
      if (r && (r.albums || []).includes(target)) {
        confirmed.add(k);
      }
    }
    if (confirmed.size === keys.length) break;
    await page.waitForTimeout(1500);
  }
  return {
    confirmed: keys.filter(k => confirmed.has(k)),
    missing: keys.filter(k => !confirmed.has(k)),
  };
}

export async function archiveSelected(page, log = console.log) {
  let triggeredBy = null;
  let openedMenu = false;

  // On the main timeline, prefer the selection bar's "More options" -> "Archive" menuitem
  // so archiving does not depend on page keyboard focus. Inside /album/ views, Google Photos
  // omits "Archive" from the More options menu, so go straight to Shift+A there.
  const isAlbumView = await page
    .evaluate(() => /\/album\//.test(window.location.pathname))
    .catch(() => false);

  if (!isAlbumView) {
    try {
      openedMenu = await page.evaluate(() => {
        const isVisibleTopBar = el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 120;
        };
        const clearBtn = [...document.querySelectorAll('button, [role="button"]')].find(el => {
          if (!isVisibleTopBar(el)) return false;
          const lbl = el.getAttribute("aria-label") || "";
          return /clear selection|取消选择|清除所选/i.test(lbl);
        });
        let moreBtn = null;
        if (clearBtn) {
          let p = clearBtn.parentElement;
          for (let d = 0; d < 6 && p; d++) {
            const cands = [...p.querySelectorAll('button, [role="button"]')].filter(el => {
              if (!isVisibleTopBar(el)) return false;
              const lbl = (el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || "").trim();
              return /^more options$|^更多选项$/i.test(lbl);
            });
            if (cands.length > 0) {
              moreBtn = cands[cands.length - 1];
              break;
            }
            p = p.parentElement;
          }
        }
        if (!moreBtn) {
          const allMore = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
            if (!isVisibleTopBar(el)) return false;
            const lbl = (el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || "").trim();
            return /^more options$|^更多选项$/i.test(lbl);
          });
          if (allMore.length > 0) moreBtn = allMore[allMore.length - 1];
        }
        if (!moreBtn) return false;
        moreBtn.click();
        return true;
      });

      if (openedMenu) {
        const deadline = Date.now() + 2000;
        let clickedItem = false;
        while (Date.now() < deadline) {
          clickedItem = await page.evaluate(() => {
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
            if (!hit) return false;
            hit.click();
            return true;
          });
          if (clickedItem) break;
          await page.waitForTimeout(150);
        }

        if (clickedItem) {
          triggeredBy = "menu";
          log("归档触发方式: 工具栏 More options -> Archive");
        } else {
          // Close the open menu without sending Escape (which can clear selection)
          await page.evaluate(() => {
            const b = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
              const r = el.getBoundingClientRect();
              const lbl = (el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || "").trim();
              return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 120 && /^more options$|^更多选项$/i.test(lbl);
            });
            if (b.length) b[b.length - 1].click();
          }).catch(() => {});
          await page.waitForTimeout(200);
        }
      }
    } catch (e) {
      log("工具栏归档菜单尝试失败，回退 Shift+A: " + (e.message || e));
    }
  }

  if (!triggeredBy) {
    triggeredBy = "shortcut";
    log(isAlbumView ? "归档触发方式: Shift+A (相册视图)" : "归档触发方式: Shift+A (回退)");
    await page.keyboard.press("Shift+A");
  }

  try {
    await waitFor(page, async () => (await countSelected(page)) === 0, {
      timeoutMs: 8000,
      intervalMs: 400,
      desc: "selection clear after archive",
    });
  } catch {
    const remaining = await countSelected(page);
    if (remaining > 0) {
      log(`警告：归档后仍有 ${remaining} 项保持选中，强制清理选中态`);
      await clearSelection(page);
    }
  }
  await page.waitForTimeout(1500);
  return true;
}

/**
 * Pure helper: map requested mediaKeys (or direct albumItemKeys) to album-scoped item keys
 * returned by snAcKc, matching either directly by albumItemKey or via dedupKey from fDcn4b.
 */
export function matchAlbumItemsForKeys(albumItems, keys, metaByKey = new Map()) {
  const byAlbumItemKey = new Map();
  const byDedupKey = new Map();
  for (const item of albumItems || []) {
    if (!item || !item.albumItemKey) continue;
    byAlbumItemKey.set(item.albumItemKey, item);
    if (item.dedupKey) {
      if (!byDedupKey.has(item.dedupKey)) byDedupKey.set(item.dedupKey, []);
      byDedupKey.get(item.dedupKey).push(item);
    }
  }

  const matched = [];
  const notInAlbum = [];
  const albumItemKeySet = new Set();

  for (const key of keys || []) {
    if (!key) continue;
    const direct = byAlbumItemKey.get(key);
    if (direct) {
      matched.push({ key, albumItemKeys: [direct.albumItemKey], matchedBy: "albumItemKey" });
      albumItemKeySet.add(direct.albumItemKey);
      continue;
    }
    const meta = metaByKey instanceof Map ? metaByKey.get(key) : metaByKey?.[key];
    const dedup = meta?.dedupKey || null;
    const hits = dedup ? byDedupKey.get(dedup) || [] : [];
    if (hits.length > 0) {
      const hitKeys = hits.map(h => h.albumItemKey);
      matched.push({ key, albumItemKeys: hitKeys, matchedBy: "dedupKey" });
      for (const hk of hitKeys) albumItemKeySet.add(hk);
    } else {
      notInAlbum.push(key);
    }
  }

  return {
    matched,
    notInAlbum,
    albumItemKeys: [...albumItemKeySet],
  };
}

/**
 * Remove mediaKeys (or albumItemKeys) from a Google Photos album via snAcKc + ycV3Nd RPC.
 * Removing from an album keeps photos intact in the library.
 */
export async function removeKeysFromAlbum(
  page,
  targetTitle,
  keys,
  { albumKey = null, metaByKey = new Map(), batchSize = 50, dryRun = false, log = console.log } = {}
) {
  const title = String(targetTitle || "").trim();
  if (!title && !albumKey) {
    throw new Error("removeKeysFromAlbum requires targetTitle or albumKey");
  }
  const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
  if (!uniqueKeys.length) {
    return {
      albumTitle: title || null,
      albumKey: albumKey || null,
      duplicateMatches: 0,
      requestedCount: 0,
      matchedKeys: [],
      notInAlbum: [],
      albumItemKeys: [],
      removedCount: 0,
      batches: 0,
      failedBatches: [],
      dryRun: Boolean(dryRun),
    };
  }

  let resolvedAlbumKey = albumKey || null;
  let resolvedTitle = title || null;
  let duplicateMatches = 0;

  if (!resolvedAlbumKey) {
    const albums = await listAlbums(page);
    const { chosen, matches } = pickExistingAlbumByTitle(albums, title);
    duplicateMatches = matches.length;
    if (!chosen) {
      throw new Error(`目标相册不存在: "${title}"`);
    }
    if (matches.length > 1) {
      log(
        `警告：发现 ${matches.length} 个同名相册 "${title}"，选用照片数最多的一个 (${chosen.key}, ${chosen.count ?? "?"} 张)；如需指定其它同名相册请传 --album-key`
      );
    }
    resolvedAlbumKey = chosen.key;
    resolvedTitle = chosen.title || title;
  }

  const albumListing = await listAlbumItems(page, resolvedAlbumKey);
  if (!resolvedTitle && albumListing.title) {
    resolvedTitle = albumListing.title;
  }

  const { matched, notInAlbum, albumItemKeys } = matchAlbumItemsForKeys(
    albumListing.items,
    uniqueKeys,
    metaByKey
  );
  const matchedKeys = matched.map(m => m.key);

  if (dryRun || !albumItemKeys.length) {
    return {
      albumTitle: resolvedTitle,
      albumKey: resolvedAlbumKey,
      duplicateMatches,
      requestedCount: uniqueKeys.length,
      matchedKeys,
      notInAlbum,
      albumItemKeys,
      removedCount: 0,
      batches: 0,
      failedBatches: [],
      dryRun: Boolean(dryRun),
    };
  }

  const step = Math.max(1, Math.min(100, Number(batchSize) || 50));
  const batches = [];
  for (let i = 0; i < albumItemKeys.length; i += step) {
    batches.push(albumItemKeys.slice(i, i + step));
  }

  let removedCount = 0;
  const failedBatches = [];
  for (let idx = 0; idx < batches.length; idx++) {
    const batch = batches[idx];
    let ok = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await removeItemsFromAlbumRpc(page, batch);
        ok = true;
        removedCount += batch.length;
        break;
      } catch (e) {
        lastErr = String(e.message || e);
        log(`相册 "${resolvedTitle || resolvedAlbumKey}" 移除批次 ${idx + 1}/${batches.length} 第 ${attempt + 1} 次失败: ${lastErr}`);
        await page.waitForTimeout(800);
      }
    }
    if (!ok) {
      failedBatches.push({ batchIndex: idx + 1, albumItemKeys: batch, error: lastErr });
    }
  }

  return {
    albumTitle: resolvedTitle,
    albumKey: resolvedAlbumKey,
    duplicateMatches,
    requestedCount: uniqueKeys.length,
    matchedKeys,
    notInAlbum,
    albumItemKeys,
    removedCount,
    batches: batches.length,
    failedBatches,
    dryRun: false,
  };
}

/**
 * Verify via fDcn4b that keys are no longer in `albumTitle`.
 */
export async function verifyNotInAlbum(
  page,
  keys,
  albumTitle,
  { concurrency = 5, retries = 3, log = console.log } = {}
) {
  const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
  if (!uniqueKeys.length || !albumTitle) {
    return { confirmed: uniqueKeys, stillInAlbum: [] };
  }
  let remaining = uniqueKeys.slice();
  const confirmed = new Set();

  for (let attempt = 0; attempt < retries && remaining.length; attempt++) {
    if (attempt > 0) await page.waitForTimeout(1200);
    const { byKey } = await metaAll(page, remaining, { concurrency, log });
    const next = [];
    for (const k of remaining) {
      const r = byKey.get(k);
      if (r && !(r.albums || []).includes(albumTitle)) {
        confirmed.add(k);
      } else {
        next.push(k);
      }
    }
    remaining = next;
  }

  return {
    confirmed: uniqueKeys.filter(k => confirmed.has(k)),
    stillInAlbum: remaining,
  };
}
