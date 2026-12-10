/**
 * upload.mjs — Upload local image/video files to Google Photos via ego-browser.
 *
 * Supported CLI forms (via gphotos.sh):
 *   gphotos.sh upload [--album NAME] [--archive] [--dry-run] <file1> [file2 ...]
 */

import fs from "node:fs";
import path from "node:path";
import { gotoWithRecovery, handleLoginRedirect, waitFor } from "./lib/browser.mjs";
import { metaAll } from "./lib/rpc.mjs";
import { readExif } from "./lib/exif.mjs";
import { selectAllByKeys } from "./lib/selection.mjs";
import { archiveSelected, ensureAlbumAndAddKeys, verifyInAlbum } from "./lib/album.mjs";

export async function readRecentAddedKeys(page, { limit = 40, reload = true, log = () => {} } = {}) {
  const onTra = await page
    .evaluate(() => /\/search\/_tra_/.test(location.pathname))
    .catch(() => false);
  if (reload || !onTra) {
    await gotoWithRecovery(page, "https://photos.google.com/search/_tra_", {
      waitUntil: "domcontentloaded",
      timeout: 45000,
      log,
    });
  }
  await waitFor(
    page,
    async () => {
      const st = await page.evaluate(() => {
        if (/accounts\.google\.com/i.test(location.href)) return "LOGIN";
        const links = document.querySelectorAll('a[href*="/photo/"]');
        if (links.length > 0) return "READY";
        if (/nothing here|no results|没有找到|暂无/i.test(document.body.innerText || "")) {
          return "EMPTY";
        }
        return null;
      });
      if (st === "LOGIN") await handleLoginRedirect(page, log);
      return st === "READY" || st === "EMPTY";
    },
    { timeoutMs: 25000, intervalMs: 400, desc: "Recently added (_tra_) page" }
  );
  await page.waitForTimeout(800);

  return await page.evaluate(maxItems => {
    const seen = new Set();
    const keys = [];
    for (const a of document.querySelectorAll('a[href*="/photo/"]')) {
      const m = (a.getAttribute("href") || "").match(/\/photo\/([A-Za-z0-9_-]+)/);
      if (m && !seen.has(m[1])) {
        seen.add(m[1]);
        keys.push(m[1]);
        if (keys.length >= maxItems) break;
      }
    }
    return keys;
  }, limit);
}

/**
 * Upload one or more local files into Google Photos and return the newly created mediaKeys + RPC metadata.
 */
export async function uploadFilesOnPage(
  page,
  filePaths,
  { log = console.log, timeoutMs = 120000 } = {}
) {
  if (!Array.isArray(filePaths) || !filePaths.length) {
    throw new Error("uploadFilesOnPage requires at least one file path");
  }

  const absPaths = filePaths.map(p => {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) throw new Error(`upload file not found: ${abs}`);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size === 0) {
      throw new Error(`upload path is not a non-empty regular file: ${abs}`);
    }
    return abs;
  });

  // 1. Snapshot existing Recently Added keys before uploading
  const beforeList = await readRecentAddedKeys(page, { limit: 50, reload: true, log });
  const beforeSet = new Set(beforeList);
  log(`上传前最近添加快照: ${beforeList.length} 条`);

  // 2. Navigate to Google Photos main page where "Create and add photos" is always available
  await gotoWithRecovery(page, "https://photos.google.com/", {
    waitUntil: "domcontentloaded",
    timeout: 45000,
    log,
  });

  const addBtnRect = await waitFor(
    page,
    async () => {
      const st = await page.evaluate(() => {
        if (/accounts\.google\.com/i.test(location.href)) return { err: "LOGIN" };
        const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(e => {
          const r = e.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const lbl = (e.getAttribute("aria-label") || "").trim();
          return /^(Create and add photos|Upload|创建和添加照片|上传)$/i.test(lbl);
        });
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: btn.getAttribute("aria-label") };
      });
      if (st?.err === "LOGIN") await handleLoginRedirect(page, log);
      return st;
    },
    { timeoutMs: 25000, intervalMs: 400, desc: "Create and add photos button" }
  );

  await page.mouse.click(addBtnRect.x, addBtnRect.y);
  await page.waitForTimeout(500);

  // 3. Find "Import photos from your computer" menu item, arm FileChooser, and click
  const importItemRect = await waitFor(
    page,
    () =>
      page.evaluate(() => {
        const items = [...document.querySelectorAll('[role="menuitem"], li')].filter(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const hit = items.find(el => {
          const aria = (el.getAttribute("aria-label") || "").trim();
          const text = (el.innerText || "").replace(/\s+/g, " ").trim();
          return /import photos from your computer|^computer$|从计算机导入|计算机/i.test(aria) ||
            /import photos from your computer|^computer$|从计算机导入|计算机/i.test(text);
        });
        if (!hit) return null;
        const r = hit.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (hit.innerText || "").trim() };
      }),
    { timeoutMs: 12000, intervalMs: 250, desc: "Import from computer menuitem" }
  );

  const chooserPromise = page.waitForFileChooser({ timeout: 15000 });
  // Give CDP Page.setInterceptFileChooserDialog a brief moment to arm before clicking
  await page.waitForTimeout(300);
  await page.mouse.click(importItemRect.x, importItemRect.y);
  const chooser = await chooserPromise;
  log(`提交上传文件 (${absPaths.length}): ${absPaths.map(p => path.basename(p)).join(", ")}`);
  await chooser.setFiles(absPaths);

  // 4. Wait for upload progress / completion toast
  await page.waitForTimeout(2000);
  const deadline = Date.now() + timeoutMs;
  let uploadStatus = "unknown";
  let toastText = "";
  let sawActive = false;

  while (Date.now() < deadline) {
    const snap = await page.evaluate(() => {
      const txt = document.body.innerText || "";
      const cancelBtn = [...document.querySelectorAll('button, [role="button"]')].some(b => {
        const r = b.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const s = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim();
        return /cancel upload|取消上传/i.test(s);
      });
      const active =
        cancelBtn ||
        /\bbacking up\b|\buploading\b|\bitems? left\b|正在备份|正在上传/i.test(txt);
      const done =
        /\b\d+\s+items?\s+backed up\b|\bbacked up\b|\b1\s+item\s+uploaded\b|\bitems?\s+uploaded\b|已备份|上传完成/i.test(txt);
      const skipped =
        /\bskipped\b|已跳过|duplicate|重复项/i.test(txt);
      const failed =
        /couldn't upload|can't upload|upload failed|无法上传|上传失败/i.test(txt);

      // Grab short snippet from any live status / alert / toast region
      const statusNodes = [
        ...document.querySelectorAll('[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]'),
      ]
        .map(n => (n.innerText || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);

      return { active, done, skipped, failed, statusSnippet: statusNodes.join(" | ").slice(0, 240) };
    });

    if (snap.statusSnippet) toastText = snap.statusSnippet;
    if (snap.active) sawActive = true;

    if (snap.failed) {
      throw new Error(`Google Photos 上传失败: ${snap.statusSnippet || "upload failed"}`);
    }
    if (snap.done && !snap.active) {
      uploadStatus = "done";
      break;
    }
    if (snap.skipped && !snap.active) {
      uploadStatus = "skipped";
      break;
    }
    if (sawActive && !snap.active) {
      uploadStatus = "settled";
      break;
    }
    // If fast small file finished before we noticed active, wait at least 4s then check _tra_
    if (!sawActive && Date.now() > deadline - timeoutMs + 5000) {
      uploadStatus = "fast_check";
      break;
    }
    await page.waitForTimeout(800);
  }

  log(`上传 UI 状态: ${uploadStatus}${toastText ? ` (${toastText})` : ""}`);
  await page.waitForTimeout(1500);

  // 5. Discover newly uploaded mediaKeys from /search/_tra_
  let newKeys = [];
  const pollLimit = uploadStatus === "skipped" ? 2 : 8;
  for (let attempt = 1; attempt <= pollLimit; attempt++) {
    const afterList = await readRecentAddedKeys(page, { limit: 50, reload: true });
    newKeys = afterList.filter(k => !beforeSet.has(k));
    log(`_tra_ 扫描第 ${attempt} 次: 发现新照片 ${newKeys.length}/${absPaths.length}`);
    if (newKeys.length >= absPaths.length) break;
    await page.waitForTimeout(2500);
  }

  let metas = [];
  if (newKeys.length > 0) {
    const { byKey } = await metaAll(page, newKeys, { concurrency: 4, retries: 2, log });
    metas = newKeys.map(k => byKey.get(k) || { key: k });
  }

  return {
    uploadStatus,
    toastText,
    requestedCount: absPaths.length,
    newKeys,
    metas,
    skippedLikely: uploadStatus === "skipped" || (newKeys.length < absPaths.length && /skip/i.test(toastText)),
  };
}

export async function runUpload({ page, config, log }) {
  const opts = config.extra?.upload || {};
  const files = opts.files || [];
  if (!files.length) {
    throw new Error("upload requires at least one file path");
  }

  const absFiles = files.map(p => {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) throw new Error(`upload file not found: ${abs}`);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size === 0) {
      throw new Error(`upload path is not a non-empty regular file: ${abs}`);
    }
    return { path: abs, name: path.basename(abs), size: st.size };
  });

  if (config.dryRun) {
    const inspected = absFiles.map(f => {
      let exif = null;
      try {
        exif = readExif(f.path);
      } catch (e) {
        exif = { err: String(e.message || e) };
      }
      return { ...f, exif };
    });
    return {
      mode: "upload",
      dryRun: true,
      album: opts.album || null,
      archive: Boolean(opts.archive),
      files: inspected,
    };
  }

  const up = await uploadFilesOnPage(
    page,
    absFiles.map(f => f.path),
    { log }
  );

  let albumResult = null;
  let archiveResult = null;

  if (up.newKeys.length > 0 && (opts.album || opts.archive)) {
    // We are already on /search/_tra_ where newKeys are at the top
    if (opts.album) {
      const addRes = await ensureAlbumAndAddKeys(page, opts.album, up.newKeys, {
        createIfMissing: true,
        log,
      });
      const verify = await verifyInAlbum(page, up.newKeys, opts.album, {
        concurrency: config.concurrency,
        log,
      });
      albumResult = {
        target: opts.album,
        albumKey: addRes.albumKey,
        created: addRes.created,
        duplicateMatches: addRes.duplicateMatches,
        picked: addRes.albumTitle,
        selected: addRes.addedCount,
        confirmed: verify.confirmed,
        missing: verify.missing,
      };
    }

    if (opts.archive) {
      const keysToArchive = opts.album ? albumResult?.confirmed || [] : up.newKeys;
      if (keysToArchive.length > 0) {
        await readRecentAddedKeys(page, { limit: 50, reload: true });
        const sel = await selectAllByKeys(page, keysToArchive, { maxScrolls: 6 });
        if (sel.length > 0) {
          await archiveSelected(page, log);
          archiveResult = { requested: keysToArchive.length, archived: sel };
        } else {
          archiveResult = { requested: keysToArchive.length, archived: [] };
        }
      } else {
        archiveResult = { requested: 0, archived: [], skippedReason: "no confirmed keys in target album" };
      }
    }
  }

  return {
    mode: "upload",
    dryRun: false,
    requestedFiles: absFiles,
    uploadStatus: up.uploadStatus,
    toastText: up.toastText,
    skippedLikely: up.skippedLikely,
    uploaded: up.metas,
    newKeys: up.newKeys,
    album: albumResult,
    archive: archiveResult,
  };
}
