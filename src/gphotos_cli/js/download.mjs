import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadFeed } from "./lib/browser.mjs";
import { evaluateExifIntegrity, inspectExifBatch } from "./lib/exif.mjs";
import { downloadOriginal, listAlbumItems, listAlbums, metaAll } from "./lib/rpc.mjs";

export function sanitizeDirName(name, fallback = "album") {
  const cleaned = String(name || "")
    .replace(/[/\\:*?"<>|\0]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "");
  return cleaned || fallback;
}

export function shortKeyTag(key) {
  const raw = String(key || "").replace(/^AF1Qip/, "");
  return raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "item";
}

export function resolveUniqueFilename(
  baseName,
  key,
  usedNames,
  { destDir = null, overwrite = false } = {}
) {
  const parsed = path.parse(String(baseName || `${key}.bin`));
  const stem = parsed.name || shortKeyTag(key);
  const ext = parsed.ext || "";

  const isTaken = candidate => {
    const low = candidate.toLowerCase();
    if (usedNames.has(low)) return true;
    if (!overwrite && destDir && fs.existsSync(path.join(destDir, candidate))) return true;
    return false;
  };

  let candidate = `${stem}${ext}`;
  if (!isTaken(candidate)) {
    usedNames.add(candidate.toLowerCase());
    return candidate;
  }

  const tag = shortKeyTag(key);
  candidate = `${stem}_${tag}${ext}`;
  let idx = 2;
  while (isTaken(candidate)) {
    candidate = `${stem}_${tag}_${idx}${ext}`;
    idx++;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

export function resolveAlbumDownloadTarget(albums, { title = null, albumKey = null } = {}) {
  const list = Array.isArray(albums) ? albums : [];
  if (albumKey) {
    const k = String(albumKey).trim();
    const hit = list.find(a => a && a.key === k);
    if (!hit) {
      throw new Error(`未找到指定 albumKey 的相册: ${k}`);
    }
    return hit;
  }

  const t = String(title || "").trim();
  if (!t) throw new Error("download album requires --album NAME or --album-key KEY");
  const hits = list.filter(a => a && a.title === t);
  if (!hits.length) {
    throw new Error(`未找到相册: "${t}"`);
  }
  if (hits.length > 1) {
    throw new Error(
      `发现 ${hits.length} 个同名相册 "${t}" (${hits
        .map(h => `${h.key}[${h.count ?? "?"}张]`)
        .join(", ")})；请改用 --album-key 指定精确相册`
    );
  }
  return hits[0];
}

export function summarizeExifAudit(items, { enabled = true } = {}) {
  if (!enabled) {
    return {
      enabled: false,
      checked: 0,
      ok: 0,
      warning: 0,
      noExif: 0,
      lost: 0,
      error: 0,
      allCameraExifIntact: null,
      lostItems: [],
      warningItems: [],
      noExifItems: [],
      errorItems: [],
    };
  }

  let checked = 0;
  let ok = 0;
  let warning = 0;
  let noExif = 0;
  let lost = 0;
  let error = 0;
  const lostItems = [];
  const warningItems = [];
  const noExifItems = [];
  const errorItems = [];

  for (const it of items || []) {
    const ev = it?.exif;
    if (!ev) continue;
    checked++;
    const brief = {
      key: it.key,
      filename: it.filename,
      status: ev.status,
      issues: ev.issues || [],
      notes: ev.notes || [],
      make: ev.make ?? null,
      model: ev.model ?? null,
      dateTimeOriginal: ev.dateTimeOriginal ?? null,
      gphotosWallTime: ev.gphotosWallTime ?? null,
      dateDeltaSec: ev.dateDeltaSec ?? null,
      hasGps: Boolean(ev.hasGps),
      gpsDeltaMeters: ev.gpsDeltaMeters ?? null,
    };

    if (ev.status === "ok") {
      ok++;
    } else if (ev.status === "warning") {
      warning++;
      warningItems.push(brief);
    } else if (ev.status === "no_exif") {
      noExif++;
      noExifItems.push(brief);
    } else if (ev.status === "lost") {
      lost++;
      lostItems.push(brief);
    } else {
      error++;
      errorItems.push({ ...brief, detail: ev.detail || null });
    }
  }

  return {
    enabled: true,
    checked,
    ok,
    warning,
    noExif,
    lost,
    error,
    allCameraExifIntact: lost === 0 && error === 0,
    lostItems,
    warningItems,
    noExifItems,
    errorItems,
  };
}

function defaultOutputDir(albumInfo) {
  const root = path.join(os.homedir(), "Downloads", "gphotos");
  if (albumInfo) {
    return path.join(root, sanitizeDirName(albumInfo.title, albumInfo.key));
  }
  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return path.join(root, `photos_${stamp}`);
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readPreviousManifest(manifestPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const map = new Map();
    for (const it of raw?.items || []) {
      if (it?.key && it?.filePath) map.set(it.key, it);
    }
    return map;
  } catch {
    return new Map();
  }
}

export async function runDownload({ page, config, log }) {
  const opts = config.extra?.download || {};
  const albumTitle = opts.album ? String(opts.album).trim() : null;
  const albumKey = opts.albumKey ? String(opts.albumKey).trim() : null;
  const explicitKeys = [...new Set((config.keys || []).filter(Boolean))];
  const dryRun = Boolean(config.dryRun || opts.dryRun);
  const overwrite = Boolean(opts.overwrite);
  const verifyExif = opts.verifyExif !== false;
  const limit = Number(opts.limit ?? config.limit ?? 0);

  if (!albumTitle && !albumKey && !explicitKeys.length) {
    throw new Error("download requires --album NAME, --album-key KEY, or one or more mediaKeys");
  }
  if ((albumTitle || albumKey) && explicitKeys.length) {
    throw new Error("download: cannot mix --album/--album-key with positional mediaKeys");
  }

  await loadFeed(page);

  let albumInfo = null;
  let totalInAlbum = null;
  let targetKeys = [];

  if (albumTitle || albumKey) {
    const albums = await listAlbums(page);
    albumInfo = resolveAlbumDownloadTarget(albums, { title: albumTitle, albumKey });
    log(`定位相册: "${albumInfo.title}" (${albumInfo.key}, 报告 ${albumInfo.count ?? "?"} 项)`);
    const listed = await listAlbumItems(page, albumInfo.key);
    totalInAlbum = listed.items.length;
    log(`相册实际拉取 ${totalInAlbum} 项`);
    targetKeys = listed.items.map(it => it.albumItemKey).filter(Boolean);
  } else {
    targetKeys = explicitKeys;
  }

  if (limit > 0 && targetKeys.length > limit) {
    targetKeys = targetKeys.slice(0, limit);
    log(`按 --limit ${limit} 截断，本次处理 ${targetKeys.length} 项`);
  }

  const outputDir = path.resolve(
    opts.outDir ? expandHome(String(opts.outDir)) : defaultOutputDir(albumInfo)
  );
  const manifestPath = path.join(outputDir, "download_manifest.json");

  const { byKey, failed: metaFailed } = await metaAll(page, targetKeys, {
    concurrency: config.concurrency,
    log,
  });
  if (metaFailed.length) {
    log(`fDcn4b 元数据拉取失败 ${metaFailed.length}/${targetKeys.length} 项（仍会尝试下载原图）`);
  }

  if (dryRun) {
    const usedNames = new Set();
    const planned = targetKeys.map(k => {
      const m = byKey.get(k) || null;
      const baseName = m?.name || `${k}.bin`;
      const filename = resolveUniqueFilename(baseName, k, usedNames, {
        destDir: outputDir,
        overwrite,
      });
      return {
        key: k,
        name: m?.name || null,
        plannedFilename: filename,
        when: m?.ts ? new Date(m.ts).toISOString() : null,
        hasCameraGps: Boolean(m?.hasCameraGps),
        locationName: m?.locationName || null,
      };
    });
    return {
      mode: "download",
      dryRun: true,
      album: albumInfo ? { key: albumInfo.key, title: albumInfo.title, count: totalInAlbum } : null,
      outputDir,
      verifyExif,
      overwrite,
      totalInAlbum,
      requested: targetKeys.length,
      metaFailedCount: metaFailed.length,
      planned,
    };
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const prevByKey = overwrite ? new Map() : readPreviousManifest(manifestPath);
  const usedNames = new Set();

  const items = [];
  const failed = [];
  let downloadedCount = 0;
  let skippedExistingCount = 0;
  let totalBytes = 0;

  for (let i = 0; i < targetKeys.length; i++) {
    const key = targetKeys[i];
    const gMeta = byKey.get(key) || null;

    // Skip if already downloaded in a prior run (same key in manifest and file still exists)
    const prev = prevByKey.get(key);
    if (!overwrite && prev && prev.filePath && fs.existsSync(prev.filePath)) {
      const st = fs.statSync(prev.filePath);
      if (st.size > 0) {
        const fname = path.basename(prev.filePath);
        usedNames.add(fname.toLowerCase());
        skippedExistingCount++;
        totalBytes += st.size;
        log(`[${i + 1}/${targetKeys.length}] 跳过已存在: ${fname} (${st.size} B)`);
        items.push({
          key,
          filename: fname,
          filePath: prev.filePath,
          size: st.size,
          detectedFormat: prev.detectedFormat || null,
          renamedExt: Boolean(prev.renamedExt),
          skippedExisting: true,
          googleMeta: gMeta,
        });
        continue;
      }
    }

    try {
      const dl = await downloadOriginal(page, key, {
        destDir: outputDir,
        fallbackName: gMeta?.name || `${key}.bin`,
        keepCompanions: true,
        resolveDestPath: normFilename => {
          const uniqueName = resolveUniqueFilename(normFilename, key, usedNames, {
            destDir: outputDir,
            overwrite,
          });
          return path.join(outputDir, uniqueName);
        },
        log: msg => log(`[${i + 1}/${targetKeys.length}] ${msg}`),
      });
      downloadedCount++;
      const compBytes = (dl.companionFiles || []).reduce((acc, c) => acc + (c.size || 0), 0);
      totalBytes += dl.size + compBytes;
      items.push({
        key,
        filename: dl.filename,
        filePath: dl.filePath,
        size: dl.size,
        detectedFormat: dl.detected?.format || null,
        renamedExt: Boolean(dl.renamedExt),
        livePhotoUnpacked: Boolean(dl.livePhotoUnpacked),
        companionFiles: (dl.companionFiles || []).map(c => ({
          filename: c.filename,
          filePath: c.filePath,
          size: c.size,
        })),
        skippedExisting: false,
        googleMeta: gMeta,
      });
    } catch (e) {
      const err = String(e?.message || e);
      log(`[${i + 1}/${targetKeys.length}] 下载失败 (${key}): ${err}`);
      failed.push({ key, name: gMeta?.name || null, error: err });
    }
  }

  // Batch EXIF integrity audit via exiftool
  if (verifyExif && items.length > 0) {
    log(`开始校验 ${items.length} 个已下载文件的 EXIF 完整性...`);
    const exifByPath = inspectExifBatch(items.map(it => it.filePath));
    for (const it of items) {
      const detailed = exifByPath.get(path.resolve(it.filePath));
      it.exif = evaluateExifIntegrity(detailed, it.googleMeta, {
        filename: it.googleMeta?.name || it.filename,
      });
    }
  }

  const exifAudit = summarizeExifAudit(items, { enabled: verifyExif });
  if (verifyExif) {
    log(
      `EXIF 校验结果: checked=${exifAudit.checked}, ok=${exifAudit.ok}, warning=${exifAudit.warning}, noExif=${exifAudit.noExif}, lost=${exifAudit.lost}, error=${exifAudit.error}`
    );
  }

  // Persist full manifest in outputDir for auditability & resume
  const manifestPayload = {
    generatedAt: new Date().toISOString(),
    album: albumInfo ? { key: albumInfo.key, title: albumInfo.title, count: totalInAlbum } : null,
    outputDir,
    requested: targetKeys.length,
    downloaded: downloadedCount,
    skippedExisting: skippedExistingCount,
    failedCount: failed.length,
    totalBytes,
    exifAudit,
    failed,
    items: items.map(it => ({
      key: it.key,
      filename: it.filename,
      filePath: it.filePath,
      size: it.size,
      detectedFormat: it.detectedFormat,
      renamedExt: it.renamedExt,
      livePhotoUnpacked: Boolean(it.livePhotoUnpacked),
      companionFiles: it.companionFiles || [],
      skippedExisting: it.skippedExisting,
      exif: it.exif || null,
    })),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifestPayload, null, 2) + "\n", "utf8");
  log(`已写入下载与 EXIF 校验清单: ${manifestPath}`);

  return {
    mode: "download",
    dryRun: false,
    album: albumInfo ? { key: albumInfo.key, title: albumInfo.title, count: totalInAlbum } : null,
    outputDir,
    manifestPath,
    totalInAlbum,
    requested: targetKeys.length,
    downloaded: downloadedCount,
    skippedExisting: skippedExistingCount,
    failedCount: failed.length,
    totalBytes,
    exifAudit,
    failed,
    items: items.map(it => ({
      key: it.key,
      filename: it.filename,
      filePath: it.filePath,
      size: it.size,
      livePhotoUnpacked: Boolean(it.livePhotoUnpacked),
      companionFiles: (it.companionFiles || []).map(c => c.filename),
      skippedExisting: it.skippedExisting,
      exifStatus: it.exif?.status ?? null,
      exifIssues: it.exif?.issues ?? [],
      exifNotes: it.exif?.notes ?? [],
    })),
  };
}
