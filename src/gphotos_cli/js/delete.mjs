import { loadFeed } from "./lib/browser.mjs";
import { deleteAlbumRpc, listAlbums, metaAll } from "./lib/rpc.mjs";
import { selectAllByKeys, verifyGone } from "./lib/selection.mjs";

/**
 * Pure helper: resolve requested album titles and/or albumKeys against the full album list.
 * Guardrails:
 * - Duplicate titles refuse ambiguous deletion unless --all-duplicates is passed (or --album-key is used).
 * - Managed albums (e.g. 📌 实验室 / 📌自拍 / 📌吃饭) are blocked unless --force is passed.
 */
export function resolveAlbumDeleteTargets(
  albums,
  {
    titles = [],
    albumKeys = [],
    allDuplicates = false,
    managedAlbums = [],
    force = false,
  } = {}
) {
  const managedSet = new Set(managedAlbums || []);
  const byKey = new Map();
  for (const a of albums || []) {
    if (a && a.key) byKey.set(a.key, a);
  }

  const matchedMap = new Map();
  const notFound = [];
  const ambiguous = [];

  for (const rawKey of albumKeys || []) {
    const k = String(rawKey || "").trim();
    if (!k) continue;
    const hit = byKey.get(k);
    if (!hit) {
      notFound.push({ type: "key", value: k });
    } else {
      matchedMap.set(hit.key, {
        key: hit.key,
        title: hit.title,
        count: hit.count ?? null,
        matchedBy: "key",
        isManagedAlbum: managedSet.has(hit.title),
      });
    }
  }

  for (const rawTitle of titles || []) {
    const t = String(rawTitle || "").trim();
    if (!t) continue;
    const hits = (albums || []).filter(a => a && a.title === t);
    if (!hits.length) {
      notFound.push({ type: "title", value: t });
    } else if (hits.length > 1 && !allDuplicates) {
      ambiguous.push({
        title: t,
        matches: hits.map(h => ({ key: h.key, title: h.title, count: h.count ?? null })),
      });
    } else {
      for (const hit of hits) {
        if (!matchedMap.has(hit.key)) {
          matchedMap.set(hit.key, {
            key: hit.key,
            title: hit.title,
            count: hit.count ?? null,
            matchedBy: "title",
            isManagedAlbum: managedSet.has(hit.title),
          });
        }
      }
    }
  }

  const matched = [...matchedMap.values()];
  const blockedManaged = force ? [] : matched.filter(m => m.isManagedAlbum);
  const deletable = force ? matched : matched.filter(m => !m.isManagedAlbum);

  return { matched, deletable, blockedManaged, notFound, ambiguous };
}

export async function runDeleteAlbum({ page, config, log }) {
  const opts = config.extra?.deleteAlbum || {};
  const titles = Array.isArray(opts.titles) ? opts.titles.filter(Boolean) : [];
  const albumKeys = Array.isArray(opts.albumKeys) ? opts.albumKeys.filter(Boolean) : [];
  if (!titles.length && !albumKeys.length) {
    throw new Error("delete_album requires at least one --album NAME or --album-key KEY");
  }

  const dryRun = Boolean(config.dryRun || opts.dryRun);
  const allDuplicates = Boolean(opts.allDuplicates);
  const force = Boolean(opts.force);

  await loadFeed(page);
  const albums = await listAlbums(page);
  log(`共发现 ${albums.length} 个相册`);

  const plan = resolveAlbumDeleteTargets(albums, {
    titles,
    albumKeys,
    allDuplicates,
    managedAlbums: config.managedAlbums || [],
    force,
  });

  if (plan.ambiguous.length > 0) {
    for (const amb of plan.ambiguous) {
      log(
        `安全拦截：相册 "${amb.title}" 存在 ${amb.matches.length} 个同名相册 (${amb.matches
          .map(m => `${m.key}[${m.count ?? "?"}张]`)
          .join(", ")})；请改用 --album-key 指定精确相册，或追加 --all-duplicates 删除全部同名相册`
      );
    }
  }
  if (plan.blockedManaged.length > 0) {
    for (const m of plan.blockedManaged) {
      log(`安全拦截："${m.title}" (${m.key}) 属于受管相册，如需删除请显式追加 --force`);
    }
  }

  if (dryRun) {
    return {
      mode: "delete_album",
      dryRun: true,
      requestedTitles: titles,
      requestedKeys: albumKeys,
      allDuplicates,
      force,
      matched: plan.matched,
      deletable: plan.deletable,
      blockedManaged: plan.blockedManaged,
      notFound: plan.notFound,
      ambiguous: plan.ambiguous,
      deleted: [],
      failed: [],
      verifiedGone: [],
      stillPresent: [],
      photosDeleted: false,
      note: "仅删除相册本身，相册内照片仍保留在 Google 相册图库中",
    };
  }

  if (plan.ambiguous.length > 0 && plan.deletable.length === 0) {
    throw new Error(
      `发现同名相册冲突，已拒绝模糊删除：${plan.ambiguous
        .map(a => `"${a.title}" (${a.matches.map(m => `${m.key}:${m.count ?? "?"}张`).join(", ")})`)
        .join("; ")}。请使用 --album-key 指定精确相册，或加 --all-duplicates`
    );
  }
  if (plan.blockedManaged.length > 0 && plan.deletable.length === 0) {
    throw new Error(
      `目标属于受管相册 (${plan.blockedManaged.map(m => m.title).join(", ")})，已拒绝删除；如需删除请显式追加 --force`
    );
  }

  const deleted = [];
  const failed = [];
  for (const target of plan.deletable) {
    log(`正在删除相册 "${target.title}" (${target.key}, ${target.count ?? "?"} 张照片 — 照片将保留在图库中)`);
    try {
      await deleteAlbumRpc(page, target.key);
      deleted.push({ key: target.key, title: target.title, count: target.count });
    } catch (e) {
      const err = String(e.message || e);
      log(`删除相册 "${target.title}" (${target.key}) 失败: ${err}`);
      failed.push({ key: target.key, title: target.title, error: err });
    }
    await page.waitForTimeout(300);
  }

  // Post-delete verification via Z5xsfc (up to 3 checks to allow backend propagation)
  const deletedKeys = deleted.map(d => d.key);
  let remainingSet = new Set(deletedKeys);
  if (deletedKeys.length > 0) {
    for (let attempt = 0; attempt < 3 && remainingSet.size > 0; attempt++) {
      if (attempt > 0) await page.waitForTimeout(1000);
      const afterAlbums = await listAlbums(page);
      const afterKeySet = new Set(afterAlbums.map(a => a.key));
      remainingSet = new Set([...remainingSet].filter(k => afterKeySet.has(k)));
    }
  }
  const verifiedGone = deletedKeys.filter(k => !remainingSet.has(k));
  const stillPresent = deletedKeys.filter(k => remainingSet.has(k));
  log(`相册删除校验: 已确认消失 ${verifiedGone.length}/${deletedKeys.length}，仍存在 ${stillPresent.length}`);

  return {
    mode: "delete_album",
    dryRun: false,
    requestedTitles: titles,
    requestedKeys: albumKeys,
    allDuplicates,
    force,
    matched: plan.matched,
    blockedManaged: plan.blockedManaged,
    notFound: plan.notFound,
    ambiguous: plan.ambiguous,
    deleted,
    failed,
    verifiedGone,
    stillPresent,
    photosDeleted: false,
    note: "仅删除相册本身，相册内照片仍保留在 Google 相册图库中",
  };
}

export async function runTrashKeys({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) throw new Error("trash_keys requires non-empty keys");
  await loadFeed(page);

  const { byKey } = await metaAll(page, keys, { concurrency: config.concurrency, log });
  if (config.dryRun) {
    log("dry-run：只预览不移入回收站");
    return {
      mode: "trash_keys",
      dryRun: true,
      requested: keys.length,
      selected: 0,
      clickedBtn: null,
      dialogs: [],
      trashed: null,
      items: keys.map(k => ({ key: k, name: byKey.get(k)?.name || null })),
    };
  }

  const selected = await selectAllByKeys(page, keys);
  log(`trash_keys 已选中 ${selected.length}/${keys.length}`);
  if (!selected.length) {
    return {
      mode: "trash_keys",
      requested: keys.length,
      selected: 0,
      clickedBtn: null,
      dialogs: [],
      trashed: null,
    };
  }

  // 优先点工具栏的「Move to trash」按钮，未命中则退回快捷键 Shift+3
  const clickedBtn = await page.evaluate(() => {
    const btns = [
      ...document.querySelectorAll('button[aria-label], [role="button"][aria-label]'),
    ];
    const b = btns.find(e =>
      /move to trash|移到回收站/i.test(e.getAttribute("aria-label") || "")
    );
    if (!b) return null;
    b.click();
    return b.getAttribute("aria-label");
  });
  log("trash 按钮: " + clickedBtn);
  if (!clickedBtn) {
    await page.keyboard.press("Shift+3");
    log("已退回快捷键 Shift+3");
  }
  await page.waitForTimeout(1500);

  const dialogLog = [];
  for (let round = 0; round < 5; round++) {
    const st = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      if (!dlg) return null;
      return {
        text: (dlg.innerText || "").replace(/\s+/g, " ").slice(0, 120),
        btns: [...dlg.querySelectorAll('button, [role="button"]')].map(b =>
          ((b.innerText || "") + "|" + (b.getAttribute("aria-label") || ""))
            .trim()
            .slice(0, 40)
        ),
      };
    });
    if (!st) break;
    dialogLog.push(st.text);

    const action = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      if (!dlg) return "no-dialog";
      const btns = [...dlg.querySelectorAll('button, [role="button"]')];
      // 顺序：先「继续/Got it」说明弹窗，再「Move to trash」确认按钮
      const wants = [
        /got it|continue|知道了|继续/i,
        /move .*trash|delete|移到回收站|删除/i,
      ];
      for (const re of wants) {
        const hit = btns.find(
          b =>
            re.test((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")) &&
            !/cancel|取消/i.test(b.innerText || "")
        );
        if (hit) {
          hit.click();
          return (
            (hit.innerText || hit.getAttribute("aria-label") || "").trim() || "clicked"
          ).slice(0, 30);
        }
      }
      return "no-match";
    });
    log(`trash 对话框 ${round}: ${st.text} -> ${action}`);
    await page.waitForTimeout(1800);
  }

  // 关掉可能残留的说明弹窗，等列表刷新
  await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return;
    const b = [...dlg.querySelectorAll('button, [role="button"]')].find(x =>
      /got it|continue|知道了|close|关闭/i.test(
        (x.innerText || "") + " " + (x.getAttribute("aria-label") || "")
      )
    );
    if (b) b.click();
  });
  await page.waitForTimeout(2000);

  const tsList = selected.map(k => byKey.get(k)?.ts).filter(Boolean);
  const oldestTs = tsList.length ? Math.min(...tsList) : Date.now() - 365 * 86400000;
  const gone = await verifyGone(page, selected, oldestTs, {
    maxScan: config.maxScan,
    defaultDays: config.days,
  });
  log("删除校验: " + JSON.stringify(gone));

  return {
    mode: "trash_keys",
    requested: keys.length,
    selected: selected.length,
    clickedBtn,
    dialogs: dialogLog,
    trashed: gone,
  };
}
