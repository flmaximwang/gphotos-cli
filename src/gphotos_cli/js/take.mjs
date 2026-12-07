import { distanceToAnchor } from "./lib/config.mjs";
import { ensureRpcReady, gotoWithRecovery, waitFor } from "./lib/browser.mjs";
import { metaAll } from "./lib/rpc.mjs";
import { removeKeysFromAlbum, verifyNotInAlbum } from "./lib/album.mjs";
import { SCREENSHOTS_TYPE } from "./put.mjs";

async function openPhotoDetail(page, key, log = console.log) {
  await gotoWithRecovery(
    page,
    `https://photos.google.com/photo/${encodeURIComponent(key)}`,
    { waitUntil: "domcontentloaded", timeout: 30000, log }
  );
  await waitFor(
    page,
    async () => {
      const st = await page.evaluate(() => {
        if (/accounts\.google\.com/i.test(location.href)) return "LOGIN";
        if (/404|can't find|找不到/i.test(document.title || "")) return "NOT_FOUND";
        const more = [...document.querySelectorAll('button, [role="button"]')].find(el => {
          const r = el.getBoundingClientRect();
          const lbl = (el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || "").trim();
          return (
            r.width > 0 &&
            r.height > 0 &&
            r.top >= 0 &&
            r.top < 120 &&
            /^more options$|^更多选项$/i.test(lbl)
          );
        });
        return more ? "READY" : null;
      });
      if (st === "LOGIN") throw new Error("Google 账号未登录（已跳转至登录页）");
      if (st === "NOT_FOUND") throw new Error(`照片不存在或无权访问: ${key}`);
      return st === "READY";
    },
    { timeoutMs: 25000, intervalMs: 350, desc: `photo detail ${key}` }
  );
  await page.waitForTimeout(1400);
}

async function openTopBarMoreMenu(page) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const moreRect = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
        const r = el.getBoundingClientRect();
        const lbl = (el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || "").trim();
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.top >= 0 &&
          r.top < 120 &&
          /^more options$|^更多选项$/i.test(lbl)
        );
      });
      const b = btns[btns.length - 1];
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (!moreRect) throw new Error("找不到照片详情页顶部 More options 按钮");
    await page.mouse.click(moreRect.x, moreRect.y);

    try {
      const items = await waitFor(
        page,
        async () => {
          const list = await page.evaluate(() =>
            [...document.querySelectorAll('[role="menuitem"]')]
              .filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
              .map(el => {
                const r = el.getBoundingClientRect();
                return {
                  text: (el.innerText || "").trim(),
                  aria: (el.getAttribute("aria-label") || "").trim(),
                  x: r.left + r.width / 2,
                  y: r.top + r.height / 2,
                };
              })
          );
          return list.length > 0 ? list : null;
        },
        { timeoutMs: 4000, intervalMs: 200, desc: "More options menu" }
      );
      return items;
    } catch {
      await page.waitForTimeout(600);
    }
  }
  throw new Error("打开 More options 菜单失败");
}

async function unarchiveSinglePhotoOnPage(page, key, log) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const items = await openTopBarMoreMenu(page);
    const arc = items.find(
      it =>
        !/unarchive|取消归档/i.test(it.text) &&
        !/unarchive|取消归档/i.test(it.aria) &&
        (/^archive\b|^归档/i.test(it.text) || /^archive\b|^归档/i.test(it.aria))
    );
    const unarc = items.find(
      it => /^unarchive\b|^取消归档/i.test(it.text) || /^unarchive\b|^取消归档/i.test(it.aria)
    );
    if (!unarc && arc) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
      return { unarchived: true, alreadyUnarchived: true };
    }
    if (!unarc) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`More options 菜单中未找到 Unarchive 项 (${key})`);
    }
    await page.mouse.click(unarc.x, unarc.y);
    await page.waitForTimeout(1400);

    // Re-open menu to confirm Archive is now shown
    const verifyItems = await openTopBarMoreMenu(page);
    const nowUnarchived = verifyItems.some(
      it =>
        !/unarchive|取消归档/i.test(it.text) &&
        !/unarchive|取消归档/i.test(it.aria) &&
        (/^archive\b|^归档/i.test(it.text) || /^archive\b|^归档/i.test(it.aria))
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
    if (nowUnarchived) {
      log(`已在详情页取消归档并确认: ${key}`);
      return { unarchived: true, alreadyUnarchived: false };
    }
    log(`取消归档复核未见 Archive (${key})，第 ${attempt + 1} 次重试`);
    await page.waitForTimeout(600);
  }
  return { unarchived: false, alreadyUnarchived: false };
}

export async function runTakeKeys({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) throw new Error("take_keys requires non-empty keys");
  const takeOpts = config.extra?.take || {};
  const dryRun = Boolean(config.dryRun || takeOpts.dryRun);
  const doUnarchive = Boolean(takeOpts.unarchive);
  const explicitAlbumKey = takeOpts.albumKey || null;

  const targetSpecs = [];
  if (Array.isArray(takeOpts.albums) && takeOpts.albums.length) {
    for (const title of [...new Set(takeOpts.albums.filter(Boolean))]) {
      targetSpecs.push({ title, albumKey: null });
    }
  } else if (Array.isArray(config.targetAlbums) && config.targetAlbums.length && !explicitAlbumKey) {
    for (const title of [...new Set(config.targetAlbums.filter(Boolean))]) {
      targetSpecs.push({ title, albumKey: null });
    }
  }
  if (explicitAlbumKey) {
    if (targetSpecs.length === 1 && !targetSpecs[0].albumKey) {
      targetSpecs[0].albumKey = explicitAlbumKey;
    } else if (!targetSpecs.some(t => t.albumKey === explicitAlbumKey)) {
      targetSpecs.push({ title: null, albumKey: explicitAlbumKey });
    }
  }
  if (!targetSpecs.length) {
    throw new Error("take_keys requires at least one --album NAME or --album-key KEY");
  }

  await ensureRpcReady(page, { log });

  log(
    `移出目标相册 (${targetSpecs.length}): ${targetSpecs
      .map(t => t.title || t.albumKey)
      .join(", ")}${dryRun ? " [DRY-RUN]" : ""}${doUnarchive ? " (+取消归档)" : ""}`
  );

  const { byKey } = await metaAll(page, keys, { concurrency: config.concurrency, log });

  const albumResults = [];
  for (const spec of targetSpecs) {
    const rmRes = await removeKeysFromAlbum(page, spec.title, keys, {
      albumKey: spec.albumKey,
      metaByKey: byKey,
      dryRun,
      log,
    });
    log(
      `相册移出 [${rmRes.albumTitle || rmRes.albumKey}]: matched=${rmRes.matchedKeys.length}/${keys.length}, removed=${rmRes.removedCount}, notInAlbum=${rmRes.notInAlbum.length}${
        dryRun ? " [DRY-RUN]" : ""
      }`
    );

    let confirmedRemoved = [];
    let stillInAlbum = [];
    if (dryRun) {
      confirmedRemoved = [];
      stillInAlbum = rmRes.matchedKeys.slice();
    } else if (rmRes.albumTitle) {
      const ver = await verifyNotInAlbum(page, keys, rmRes.albumTitle, {
        concurrency: config.concurrency,
        log,
      });
      confirmedRemoved = ver.confirmed;
      stillInAlbum = ver.stillInAlbum;
      log(
        `移出复核 [${rmRes.albumTitle}]: ${confirmedRemoved.length}/${keys.length} 确认已不在相册中`
      );
    } else {
      confirmedRemoved = keys.slice();
      stillInAlbum = [];
    }

    albumResults.push({
      album: rmRes.albumTitle,
      albumKey: rmRes.albumKey,
      duplicateMatches: rmRes.duplicateMatches,
      matchedKeys: rmRes.matchedKeys,
      alreadyNotInAlbum: rmRes.notInAlbum,
      albumItemKeys: rmRes.albumItemKeys,
      removedCount: rmRes.removedCount,
      failedBatches: rmRes.failedBatches,
      confirmedRemoved,
      stillInAlbum,
    });
  }

  const confirmedAll = dryRun
    ? []
    : keys.filter(k => albumResults.every(ar => ar.confirmedRemoved.includes(k)));
  const failedAny = dryRun ? [] : keys.filter(k => !confirmedAll.includes(k));

  let unarchived = null;
  if (doUnarchive && !dryRun && confirmedAll.length > 0) {
    const unarchiveResults = [];
    for (const key of confirmedAll) {
      try {
        await openPhotoDetail(page, key, log);
        const r = await unarchiveSinglePhotoOnPage(page, key, log);
        unarchiveResults.push({ key, ok: r.unarchived, ...r });
      } catch (e) {
        const errMsg = String(e?.message || e);
        log(`取消归档失败 (${key}): ${errMsg}`);
        unarchiveResults.push({ key, ok: false, unarchived: false, error: errMsg });
      }
    }
    unarchived = {
      requested: confirmedAll.length,
      succeeded: unarchiveResults.filter(r => r.ok).map(r => r.key),
      alreadyUnarchived: unarchiveResults.filter(r => r.alreadyUnarchived).map(r => r.key),
      failed: unarchiveResults
        .filter(r => !r.ok)
        .map(r => ({ key: r.key, error: r.error || "failed" })),
    };
  }

  const first = albumResults[0];
  return {
    mode: "take_keys",
    dryRun,
    album: first.album,
    albums: albumResults.map(ar => ar.album || ar.albumKey),
    albumKey: first.albumKey,
    duplicateMatches: first.duplicateMatches,
    requested: keys.length,
    matchedKeys: first.matchedKeys,
    alreadyNotInAlbum: first.alreadyNotInAlbum,
    removedCount: albumResults.reduce((acc, ar) => acc + ar.removedCount, 0),
    confirmedRemoved: confirmedAll,
    failedToRemove: failedAny,
    albumResults,
    unarchiveRequested: doUnarchive,
    unarchived,
    details: keys.map(k => {
      const r = byKey.get(k) || {};
      return {
        key: k,
        name: r.name || null,
        when: r.ts ? new Date(r.ts).toISOString() : null,
        dist: r.lat != null ? distanceToAnchor(config.anchor, r.lat, r.lng) : null,
      };
    }),
  };
}

async function takeOnePhotoFromCollection(page, key, targetKind, { doUnarchive, dryRun, log }) {
  await openPhotoDetail(page, key, log);
  const items = await openTopBarMoreMenu(page);

  let removedFromCollection = false;
  let alreadyNotInCollection = false;
  let matchedMenuText = null;

  const isScreenshot = targetKind === "screenshot";
  const removeRe = isScreenshot
    ? /remove from screenshots|从屏幕截图.*移除|从截图.*移除/i
    : /remove from documents|从文档.*移除/i;
  const addRe = isScreenshot
    ? /add to screenshots|添加到屏幕截图|添加到截图/i
    : /add to documents|添加到文档/i;

  const removeHit = items.find(it => removeRe.test(it.text) || removeRe.test(it.aria));
  const addHit = items.find(it => addRe.test(it.text) || addRe.test(it.aria));

  if (!removeHit && addHit) {
    alreadyNotInCollection = true;
    matchedMenuText = addHit.text;
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
  } else if (!removeHit) {
    await page.keyboard.press("Escape").catch(() => {});
    throw new Error(
      `More options 菜单中未找到 "${
        isScreenshot ? "Remove from screenshots" : "Remove from documents"
      }" (${key}); 可见项: ${items.map(x => x.text).join(", ")}`
    );
  } else if (dryRun) {
    matchedMenuText = removeHit.text;
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
  } else {
    matchedMenuText = removeHit.text;
    await page.mouse.click(removeHit.x, removeHit.y);
    await page.waitForTimeout(1400);
    removedFromCollection = true;
    log(
      `已移出 ${isScreenshot ? SCREENSHOTS_TYPE : "Documents"}: ${key}`
    );
  }

  let unarchiveRes = null;
  if (!dryRun && doUnarchive) {
    unarchiveRes = await unarchiveSinglePhotoOnPage(page, key, log);
  }

  return {
    key,
    ok: dryRun
      ? Boolean(matchedMenuText)
      : Boolean(removedFromCollection || alreadyNotInCollection),
    dryRun,
    collection: isScreenshot ? SCREENSHOTS_TYPE : "Documents",
    matchedMenuText,
    removedFromCollection,
    alreadyNotInCollection,
    unarchived: unarchiveRes ? unarchiveRes.unarchived : null,
    alreadyUnarchived: unarchiveRes ? unarchiveRes.alreadyUnarchived : null,
  };
}

export async function runTakeDocument({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) throw new Error("take_document requires non-empty keys");
  const takeOpts = config.extra?.take || {};
  const targetKind = takeOpts.kind === "screenshot" ? "screenshot" : "document";
  const doUnarchive = Boolean(takeOpts.unarchive);
  const dryRun = Boolean(config.dryRun || takeOpts.dryRun);

  log(
    `移出原生集合: kind="${targetKind}", keys=${keys.length}${
      dryRun ? " [DRY-RUN]" : ""
    }${doUnarchive ? " (+取消归档)" : ""}`
  );

  const results = [];
  for (const key of keys) {
    try {
      const r = await takeOnePhotoFromCollection(page, key, targetKind, {
        doUnarchive,
        dryRun,
        log,
      });
      results.push(r);
    } catch (e) {
      const errMsg = String(e?.message || e);
      log(`移出原生集合失败 (${key}): ${errMsg}`);
      results.push({
        key,
        ok: false,
        dryRun,
        collection: targetKind === "screenshot" ? SCREENSHOTS_TYPE : "Documents",
        error: errMsg,
      });
    }
  }

  const succeeded = results.filter(r => r.ok).map(r => r.key);
  const failed = results.filter(r => !r.ok).map(r => ({ key: r.key, error: r.error || "failed" }));
  const alreadyNotInCollection = results
    .filter(r => r.alreadyNotInCollection)
    .map(r => r.key);
  const unarchivedKeys = results.filter(r => r.unarchived === true).map(r => r.key);

  return {
    mode: "take_document",
    collection: targetKind === "screenshot" ? SCREENSHOTS_TYPE : "Documents",
    dryRun,
    unarchiveRequested: doUnarchive,
    requested: keys.length,
    succeeded,
    alreadyNotInCollection,
    unarchivedCount: unarchivedKeys.length,
    unarchivedKeys,
    failed,
    results,
  };
}
