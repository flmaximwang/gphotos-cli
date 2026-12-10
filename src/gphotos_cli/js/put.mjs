import { distanceToAnchor } from "./lib/config.mjs";
import {
  detectPhotoPageState,
  gotoWithRecovery,
  handleLoginRedirect,
  loadFeed,
  waitFor,
} from "./lib/browser.mjs";
import { listAlbums, metaAll } from "./lib/rpc.mjs";
import { AuthHandoffError } from "./lib/session.mjs";
import { ensureSelected, selectAllByKeys, verifyGone } from "./lib/selection.mjs";
import {
  archiveSelected,
  ensureAlbumAndAddKeys,
  pickExistingAlbumByTitle,
  verifyInAlbum,
} from "./lib/album.mjs";

export const DOCUMENT_TYPES = [
  "Books & magazines",
  "Event information",
  "Identity",
  "Notes",
  "Payment methods",
  "Receipts",
  "Recipes & menus",
  "Social",
];

export const SCREENSHOTS_TYPE = "Screenshots & recordings";

const DOCUMENT_ALIASES = {
  "books & magazines": "Books & magazines",
  "books and magazines": "Books & magazines",
  books: "Books & magazines",
  book: "Books & magazines",
  magazines: "Books & magazines",
  magazine: "Books & magazines",
  "书籍": "Books & magazines",
  "书刊": "Books & magazines",
  "书页": "Books & magazines",
  "书籍杂志": "Books & magazines",

  "event information": "Event information",
  event: "Event information",
  events: "Event information",
  ticket: "Event information",
  tickets: "Event information",
  "活动": "Event information",
  "活动信息": "Event information",
  "票据": "Event information",
  "门票": "Event information",
  "行程单": "Event information",

  identity: "Identity",
  id: "Identity",
  ids: "Identity",
  passport: "Identity",
  certificate: "Identity",
  "证件": "Identity",
  "身份": "Identity",
  "身份证件": "Identity",

  notes: "Notes",
  note: "Notes",
  whiteboard: "Notes",
  slides: "Notes",
  ppt: "Notes",
  "笔记": "Notes",
  "备忘": "Notes",
  "白板": "Notes",
  "资料": "Notes",
  "幻灯片": "Notes",

  "payment methods": "Payment methods",
  payment: "Payment methods",
  payments: "Payment methods",
  card: "Payment methods",
  "支付": "Payment methods",
  "支付方式": "Payment methods",
  "付款": "Payment methods",
  "银行卡": "Payment methods",

  receipts: "Receipts",
  receipt: "Receipts",
  invoice: "Receipts",
  invoices: "Receipts",
  bill: "Receipts",
  bills: "Receipts",
  "收据": "Receipts",
  "小票": "Receipts",
  "发票": "Receipts",
  "账单": "Receipts",

  "recipes & menus": "Recipes & menus",
  "recipes and menus": "Recipes & menus",
  recipes: "Recipes & menus",
  recipe: "Recipes & menus",
  menus: "Recipes & menus",
  menu: "Recipes & menus",
  "食谱": "Recipes & menus",
  "菜单": "Recipes & menus",
  "食谱菜单": "Recipes & menus",

  social: "Social",
  chat: "Social",
  "社交": "Social",
  "聊天": "Social",
  "聊天记录": "Social",

  "screenshots & recordings": SCREENSHOTS_TYPE,
  "screenshots and recordings": SCREENSHOTS_TYPE,
  screenshots: SCREENSHOTS_TYPE,
  screenshot: SCREENSHOTS_TYPE,
  "截图": SCREENSHOTS_TYPE,
  "录屏": SCREENSHOTS_TYPE,
};

export function normalizeDocumentType(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const hit = DOCUMENT_ALIASES[s.toLowerCase()];
  return hit || null;
}

export async function runPutKeys({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) throw new Error("put_keys requires non-empty keys");
  const putOpts = config.extra?.put || config.extra?.apply || {};
  const skipArchive = Boolean(putOpts.noArchive);
  const dryRun = Boolean(config.dryRun || putOpts.dryRun);
  const targetAlbums =
    Array.isArray(config.targetAlbums) && config.targetAlbums.length
      ? [...new Set(config.targetAlbums.filter(Boolean))]
      : [config.targetAlbum];

  await loadFeed(page);

  log(
    `目标相册 (${targetAlbums.length}): ${targetAlbums.join(", ")}${
      dryRun ? " [DRY-RUN]" : ""
    }${skipArchive ? "（--no-archive：仅入册不归档）" : ""}`
  );
  const { byKey } = await metaAll(page, keys, { concurrency: config.concurrency, log });

  if (dryRun) {
    const existingAlbums = await listAlbums(page).catch(() => []);
    const albumResults = targetAlbums.map(target => {
      const alreadyIn = keys.filter(k => (byKey.get(k)?.albums || []).includes(target));
      const needAdd = keys.filter(k => !alreadyIn.includes(k));
      const { chosen, matches } = pickExistingAlbumByTitle(existingAlbums, target);
      return {
        album: target,
        albumKey: chosen?.key || null,
        albumExists: Boolean(chosen),
        albumCreated: false,
        wouldCreateAlbum: !chosen && needAdd.length > 0,
        duplicateMatches: matches.length,
        alreadyInAlbum: alreadyIn,
        wouldAdd: needAdd,
        selectedForAdd: 0,
        addedTo: null,
        confirmedAdded: [],
        failedToAdd: [],
      };
    });
    const first = albumResults[0];
    return {
      mode: "put_keys",
      dryRun: true,
      album: first.album,
      albums: targetAlbums,
      albumKey: first.albumKey,
      albumCreated: false,
      duplicateMatches: first.duplicateMatches,
      requested: keys.length,
      alreadyInAlbum: first.alreadyInAlbum,
      selectedForAdd: 0,
      addedTo: null,
      confirmedAdded: [],
      failedToAdd: [],
      albumResults,
      skippedArchive: skipArchive,
      archived: null,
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

  const albumResults = [];
  for (const target of targetAlbums) {
    const alreadyIn = keys.filter(k => (byKey.get(k)?.albums || []).includes(target));
    const needAdd = keys.filter(k => !alreadyIn.includes(k));

    let addedTo = null;
    let addResult = null;
    if (needAdd.length > 0) {
      addResult = await ensureAlbumAndAddKeys(page, target, needAdd, {
        createIfMissing: true,
        log,
      });
      addedTo = addResult.albumTitle;
      log(
        `加入相册: ${addResult.albumTitle} (key=${addResult.albumKey}, created=${addResult.created}, added=${addResult.addedCount}/${needAdd.length})`
      );
    }

    // 关键护栏：对所有请求 key 用 fDcn4b 复核，只归档确认已在目标相册中的照片
    const ver = await verifyInAlbum(page, keys, target, { concurrency: config.concurrency, log });
    log(`入册复核 [${target}]: ${ver.confirmed.length}/${keys.length} 确认在相册中`);

    albumResults.push({
      album: target,
      albumKey: addResult?.albumKey || null,
      albumCreated: Boolean(addResult?.created),
      duplicateMatches: addResult?.duplicateMatches || 0,
      alreadyInAlbum: alreadyIn,
      selectedForAdd: addResult?.addedCount ?? 0,
      addedTo,
      confirmedAdded: ver.confirmed,
      failedToAdd: ver.missing,
    });
  }

  // Keys confirmed in ALL requested target albums
  const confirmedAll = keys.filter(k =>
    albumResults.every(ar => ar.confirmedAdded.includes(k))
  );
  const failedAny = keys.filter(k => !confirmedAll.includes(k));

  let archived = null;
  if (!skipArchive && confirmedAll.length > 0) {
    const selectedForArchive = await selectAllByKeys(page, confirmedAll);
    log(`待归档已选中 ${selectedForArchive.length}/${confirmedAll.length}`);
    if (selectedForArchive.length > 0) {
      await ensureSelected(page, confirmedAll, log);
      await archiveSelected(page, log);
      const tsList = selectedForArchive.map(k => byKey.get(k)?.ts).filter(Boolean);
      const oldestTs = tsList.length
        ? Math.min(...tsList)
        : Date.now() - config.days * 86400000;
      archived = await verifyGone(page, selectedForArchive, oldestTs, {
        maxScan: config.maxScan,
        defaultDays: config.days,
      });
      log("归档校验: " + JSON.stringify(archived));
    }
  }

  const first = albumResults[0];
  return {
    mode: "put_keys",
    album: first.album,
    albums: targetAlbums,
    albumKey: first.albumKey,
    albumCreated: first.albumCreated,
    duplicateMatches: first.duplicateMatches,
    requested: keys.length,
    alreadyInAlbum: first.alreadyInAlbum,
    selectedForAdd: first.selectedForAdd,
    addedTo: first.addedTo,
    confirmedAdded: confirmedAll,
    failedToAdd: failedAny,
    albumResults,
    skippedArchive: skipArchive,
    archived,
    details: keys.map(k => {
      const r = byKey.get(k) || {};
      return {
        key: k,
        name: r.name || null,
        when: r.ts ? new Date(r.ts).toISOString() : null,
        dist:
          r.lat != null
            ? distanceToAnchor(config.anchor, r.lat, r.lng)
            : null,
      };
    }),
  };
}

async function openPhotoDetailForDoc(page, key, log = console.log) {
  await gotoWithRecovery(
    page,
    `https://photos.google.com/photo/${encodeURIComponent(key)}`,
    { waitUntil: "domcontentloaded", timeout: 30000, log }
  );
  await waitFor(
    page,
    async () => {
      const st = await detectPhotoPageState(page, { requireMoreOptions: true });
      if (st === "LOGIN") await handleLoginRedirect(page, log);
      if (st === "NOT_FOUND") throw new Error(`照片不存在或无权访问: ${key}`);
      return st === "READY";
    },
    { timeoutMs: 25000, intervalMs: 350, desc: `photo detail ${key}` }
  );
  // Wait for Wiz top-bar event handlers to hydrate completely
  await page.waitForTimeout(1600);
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

async function archiveSinglePhotoOnPage(page, key, log) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const items = await openTopBarMoreMenu(page);
    const unarc = items.find(
      it => /^unarchive\b|^取消归档/i.test(it.text) || /^unarchive\b|^取消归档/i.test(it.aria)
    );
    if (unarc) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
      return { archived: true, alreadyArchived: true };
    }
    const arc = items.find(
      it =>
        !/unarchive|取消归档/i.test(it.text) &&
        !/unarchive|取消归档/i.test(it.aria) &&
        (/^archive\b|^归档/i.test(it.text) || /^archive\b|^归档/i.test(it.aria))
    );
    if (!arc) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`More options 菜单中未找到 Archive 项 (${key})`);
    }
    await page.mouse.click(arc.x, arc.y);
    await page.waitForTimeout(1400);

    // Re-open menu to confirm Unarchive is now shown
    const verifyItems = await openTopBarMoreMenu(page);
    const nowArchived = verifyItems.some(
      it => /^unarchive\b|^取消归档/i.test(it.text) || /^unarchive\b|^取消归档/i.test(it.aria)
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
    if (nowArchived) {
      log(`已在详情页归档并确认: ${key}`);
      return { archived: true, alreadyArchived: false };
    }
    log(`归档复核未见 Unarchive (${key})，第 ${attempt + 1} 次重试`);
    await page.waitForTimeout(600);
  }
  return { archived: false, alreadyArchived: false };
}

async function putOnePhotoToDocument(page, key, documentType, { skipArchive, dryRun, log }) {
  await openPhotoDetailForDoc(page, key, log);
  const items = await openTopBarMoreMenu(page);

  let addedToDocument = false;
  let alreadyInDocuments = false;
  let matchedOption = null;
  let optionDataId = null;

  if (documentType === SCREENSHOTS_TYPE) {
    const removeHit = items.find(it =>
      /remove from screenshots/i.test(it.text) || /remove from screenshots/i.test(it.aria)
    );
    const addHit = items.find(it =>
      /add to screenshots/i.test(it.text) || /add to screenshots/i.test(it.aria)
    );
    if (removeHit && !addHit) {
      alreadyInDocuments = true;
      matchedOption = SCREENSHOTS_TYPE;
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    } else if (!addHit) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`More options 菜单中未找到 "Add to screenshots & recordings" (${key})`);
    } else if (dryRun) {
      matchedOption = addHit.text;
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    } else {
      await page.mouse.click(addHit.x, addHit.y);
      await page.waitForTimeout(1400);
      addedToDocument = true;
      matchedOption = SCREENSHOTS_TYPE;
      log(`已加入 Screenshots & recordings: ${key}`);
    }
  } else {
    const addDocHit = items.find(
      it => /add to documents/i.test(it.text) || /add to documents/i.test(it.aria)
    );
    const removeDocHit = items.find(
      it => /remove from documents/i.test(it.text) || /remove from documents/i.test(it.aria)
    );
    if (!addDocHit && removeDocHit) {
      alreadyInDocuments = true;
      matchedOption = documentType;
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(250);
    } else if (!addDocHit) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(
        `More options 菜单中未找到 "Add to documents" (${key}); 可见项: ${items
          .map(x => x.text)
          .join(", ")}`
      );
    } else {
      await page.mouse.click(addDocHit.x, addDocHit.y);
      const optionInfo = await waitFor(
        page,
        async () => {
          return await page.evaluate(targetType => {
            const dlg = document.querySelector('[role="dialog"]');
            if (!dlg) return null;
            const opts = [...dlg.querySelectorAll('[role="option"], li')].filter(el => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && (el.innerText || "").trim();
            });
            if (!opts.length) return null;
            const hit = opts.find(
              el => (el.innerText || "").trim().toLowerCase() === targetType.toLowerCase()
            );
            if (!hit) {
              return {
                found: false,
                available: opts.map(el => (el.innerText || "").trim()),
              };
            }
            const r = hit.getBoundingClientRect();
            return {
              found: true,
              text: (hit.innerText || "").trim(),
              ariaSelected: hit.getAttribute("aria-selected"),
              dataId: hit.getAttribute("data-id") || hit.getAttribute("data-value") || null,
              x: r.left + r.width / 2,
              y: r.top + r.height / 2,
            };
          }, documentType);
        },
        { timeoutMs: 8000, intervalMs: 250, desc: `Add to documents dialog (${key})` }
      );

      if (!optionInfo.found) {
        await page.keyboard.press("Escape").catch(() => {});
        throw new Error(
          `Add to documents 对话框中未找到分类 "${documentType}"；可选: ${(
            optionInfo.available || []
          ).join(", ")}`
        );
      }

      matchedOption = optionInfo.text;
      optionDataId = optionInfo.dataId;

      if (dryRun) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(300);
      } else {
        await page.mouse.click(optionInfo.x, optionInfo.y);
        // Wait for dialog to close after selection
        await waitFor(
          page,
          async () =>
            await page.evaluate(() => !document.querySelector('[role="dialog"]')),
          { timeoutMs: 8000, intervalMs: 250, desc: "Add to documents dialog close" }
        ).catch(() => {});
        await page.waitForTimeout(1000);
        addedToDocument = true;
        log(`已加入 Documents [${matchedOption}]: ${key}`);
      }
    }
  }

  let archiveRes = null;
  if (!dryRun && !skipArchive) {
    archiveRes = await archiveSinglePhotoOnPage(page, key, log);
  }

  return {
    key,
    ok: dryRun ? Boolean(matchedOption) : Boolean(addedToDocument || alreadyInDocuments),
    dryRun,
    documentType: matchedOption || documentType,
    optionDataId,
    addedToDocument,
    alreadyInDocuments,
    archived: archiveRes ? archiveRes.archived : null,
    alreadyArchived: archiveRes ? archiveRes.alreadyArchived : null,
  };
}

export async function runPutDocument({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) throw new Error("put_document requires non-empty keys");
  const docOpts = config.extra?.document || {};
  const documentType = normalizeDocumentType(docOpts.type);
  if (!documentType) {
    throw new Error(
      `不支持的 document 类型: ${JSON.stringify(docOpts.type)}；可选: ${DOCUMENT_TYPES.join(", ")} (或 "${SCREENSHOTS_TYPE}")`
    );
  }
  const skipArchive = Boolean(docOpts.noArchive);
  const dryRun = Boolean(config.dryRun || docOpts.dryRun);

  log(
    `Documents 归类: type="${documentType}", keys=${keys.length}${
      dryRun ? " [DRY-RUN]" : ""
    }${skipArchive ? " [--no-archive]" : " (+自动归档)"}`
  );

  const results = [];
  for (const key of keys) {
    try {
      const r = await putOnePhotoToDocument(page, key, documentType, {
        skipArchive,
        dryRun,
        log,
      });
      results.push(r);
    } catch (e) {
      if (e instanceof AuthHandoffError || e?.name === "AuthHandoffError") throw e;
      const errMsg = String(e?.message || e);
      log(`Documents 处理失败 (${key}): ${errMsg}`);
      results.push({
        key,
        ok: false,
        dryRun,
        documentType,
        error: errMsg,
      });
    }
  }

  const succeeded = results.filter(r => r.ok).map(r => r.key);
  const failed = results.filter(r => !r.ok).map(r => ({ key: r.key, error: r.error || "failed" }));
  const alreadyInDocuments = results.filter(r => r.alreadyInDocuments).map(r => r.key);
  const archivedKeys = results.filter(r => r.archived === true).map(r => r.key);

  return {
    mode: "put_document",
    documentType,
    dryRun,
    skippedArchive: skipArchive,
    requested: keys.length,
    succeeded,
    alreadyInDocuments,
    archivedCount: archivedKeys.length,
    archivedKeys,
    failed,
    results,
  };
}

export { runPutKeys as runApplyKeys };
