import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureRpcReady } from "./browser.mjs";
import { normalizeFilenameForBuffer } from "./exif.mjs";

function isTokenOrAuthError(errMsg) {
  const s = String(errMsg || "");
  return /missing WIZ_global_data tokens|http (400|401|403)\b/i.test(s);
}

export async function meta(page, keys, concurrency = 5) {
  if (!keys.length) return [];
  return await page.evaluate(
    async ({ keys, concurrency }) => {
      const g = window.WIZ_global_data || {};
      if (!g.SNlM0e || !g.FdrFJe || !g.cfb2h) {
        return keys.map(key => ({ key, err: "missing WIZ_global_data tokens" }));
      }
      const results = new Array(keys.length);
      let cursor = 0;

      async function fetchOne(key) {
        const req = JSON.stringify([[["fDcn4b", JSON.stringify([key]), null, "generic"]]]);
        const url =
          `https://photos.google.com/_/PhotosUi/data/batchexecute?rpcids=fDcn4b&source-path=%2F` +
          `&f.sid=${encodeURIComponent(g.FdrFJe)}&bl=${encodeURIComponent(g.cfb2h)}` +
          `&hl=en&soc-app=165&soc-platform=1&soc-device=1` +
          `&_reqid=${Math.floor(Math.random() * 1e6)}&rt=c&at=${encodeURIComponent(g.SNlM0e)}`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 6000);
        try {
          const r = await fetch(url, {
            method: "POST",
            credentials: "include",
            signal: ctrl.signal,
            headers: {
              "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
              "x-same-domain": "1",
            },
            body: "f.req=" + encodeURIComponent(req),
          });
          const t = await r.text();
          const line = t.split("\n").find(l => l.startsWith('[["wrb.fr","fDcn4b"'));
          if (!line) return { key, err: `http ${r.status}` };
          let d = JSON.parse(JSON.parse(line)[0][2]);
          if (Array.isArray(d) && Array.isArray(d[0])) d = d[0];
          const geo = d[9] && d[9][0] && Array.isArray(d[9][0]) ? d[9][0] : null;
          const locEntry =
            d[13] && d[13][2] && Array.isArray(d[13][2]) && d[13][2][0] ? d[13][2][0] : null;
          const locationName =
            locEntry && locEntry[1] && locEntry[1][0] && typeof locEntry[1][0][0] === "string"
              ? locEntry[1][0][0]
              : null;
          const locationHierarchy =
            d[13] && Array.isArray(d[13][2])
              ? d[13][2]
                  .map(e => (e && e[1] && e[1][0] && typeof e[1][0][0] === "string" ? e[1][0][0] : null))
                  .filter(Boolean)
              : [];
          const locGeo = d[13] && d[13][0] && Array.isArray(d[13][0]) ? d[13][0] : null;
          const albums = [...JSON.stringify(d).matchAll(/"\d{5,9}":\[1,"([^"]+)"/g)].map(
            m => m[1]
          );
          return {
            key,
            dedupKey: typeof d[11] === "string" && d[11] ? d[11] : null,
            name: d[2] || null,
            description: typeof d[1] === "string" ? d[1] : "",
            ts: d[3] || null,
            tzOffsetMs: typeof d[4] === "number" ? d[4] : null,
            lat: geo ? geo[0] / 1e7 : null,
            lng: geo ? geo[1] / 1e7 : null,
            hasCameraGps: Boolean(geo) && d[9]?.[3] !== 1,
            locationName,
            locationHierarchy,
            locationLat: locGeo ? locGeo[0] / 1e7 : null,
            locationLng: locGeo ? locGeo[1] / 1e7 : null,
            albums,
          };
        } catch (e) {
          return { key, err: String(e.message || e) };
        } finally {
          clearTimeout(timer);
        }
      }

      async function worker() {
        while (true) {
          const idx = cursor++;
          if (idx >= keys.length) break;
          results[idx] = await fetchOne(keys[idx]);
        }
      }

      const n = Math.min(concurrency, keys.length);
      await Promise.all(Array.from({ length: n }, () => worker()));
      return results;
    },
    { keys, concurrency }
  );
}

// 小批量 + 失败重试：page.evaluate 有 15s 硬上限，批量太大会整批超时
export async function metaAll(
  page,
  keys,
  { chunkSize = 8, retries = 2, concurrency = 5, log = console.log } = {}
) {
  const byKey = new Map();
  const pending = [...keys];
  let refreshed = false;
  for (let attempt = 0; attempt <= retries && pending.length; attempt++) {
    const still = [];
    let sawAuthError = false;
    for (let i = 0; i < pending.length; i += chunkSize) {
      const chunk = pending.slice(i, i + chunkSize);
      let rows;
      try {
        rows = await meta(page, chunk, concurrency);
      } catch (e) {
        log(`meta chunk failed (attempt ${attempt + 1}): ${String(e.message || e)}`);
        still.push(...chunk);
        continue;
      }
      for (const r of rows) {
        if (r.err) {
          if (isTokenOrAuthError(r.err)) sawAuthError = true;
          still.push(r.key);
        } else {
          byKey.set(r.key, r);
        }
      }
    }
    pending.length = 0;
    pending.push(...still);
    if (pending.length && sawAuthError && !refreshed) {
      refreshed = true;
      log("metaAll: WIZ token/auth error detected, reloading photos.google.com once…");
      await ensureRpcReady(page, { forceReload: true, log });
      continue;
    }
    if (pending.length) await page.waitForTimeout(800);
  }
  return { byKey, failed: pending };
}

/**
 * Query VrseUb RPC for a photo's original download URL and basic dimensions/timestamps.
 */
export async function getDownloadInfo(page, key) {
  return await page.evaluate(async key => {
    const g = window.WIZ_global_data || {};
    if (!g.SNlM0e || !g.FdrFJe || !g.cfb2h) {
      return { key, err: "missing WIZ_global_data tokens" };
    }
    const req = JSON.stringify([[["VrseUb", JSON.stringify([key, null, null, true]), null, "generic"]]]);
    const url =
      `https://photos.google.com/_/PhotosUi/data/batchexecute?rpcids=VrseUb&source-path=%2F` +
      `&f.sid=${encodeURIComponent(g.FdrFJe)}&bl=${encodeURIComponent(g.cfb2h)}` +
      `&hl=en&soc-app=165&soc-platform=1&soc-device=1` +
      `&_reqid=${Math.floor(Math.random() * 1e6)}&rt=c&at=${encodeURIComponent(g.SNlM0e)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetch(url, {
        method: "POST",
        credentials: "include",
        signal: ctrl.signal,
        headers: {
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          "x-same-domain": "1",
        },
        body: "f.req=" + encodeURIComponent(req),
      });
      const t = await r.text();
      const line = t.split("\n").find(l => l.startsWith('[["wrb.fr","VrseUb"'));
      if (!line) return { key, err: `VrseUb http ${r.status}` };
      const d = JSON.parse(JSON.parse(line)[0][2]);
      const baseUrl = d?.[0]?.[1]?.[0] || null;
      const downloadUrl =
        (typeof d?.[1] === "string" && d[1].startsWith("http") ? d[1] : null) ||
        (baseUrl ? `${baseUrl}=d` : null);
      return {
        key,
        downloadUrl,
        baseUrl,
        width: d?.[0]?.[1]?.[1] || null,
        height: d?.[0]?.[1]?.[2] || null,
        takenMs: d?.[0]?.[2] || null,
        uploadedMs: d?.[0]?.[5] || null,
      };
    } catch (e) {
      return { key, err: String(e.message || e) };
    } finally {
      clearTimeout(timer);
    }
  }, key);
}

/**
 * Download the original photo bytes via the authenticated browser context and write to destDir
 * with a filename extension matching the real container magic bytes.
 */
function isZipBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07) &&
    (buf[3] === 0x04 || buf[3] === 0x06 || buf[3] === 0x08)
  );
}

function isSignedDirectDownloadUrl(url) {
  try {
    const u = new URL(url);
    return /(^|\.)video-downloads\.googleusercontent\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

function downloadViaCurlToFile(url, outFile, { timeoutMs = 90000 } = {}) {
  const maxSecs = Math.max(15, Math.ceil(timeoutMs / 1000));
  const hdrOut = execFileSync(
    "curl",
    ["-sS", "-L", "-f", "-D", "-", "-o", outFile, "--max-time", String(maxSecs), url],
    { encoding: "utf8", timeout: (maxSecs + 10) * 1000 }
  );
  const ctMatches = [...String(hdrOut || "").matchAll(/content-type:\s*([^\r\n]+)/gi)];
  const contentType = ctMatches.length ? ctMatches[ctMatches.length - 1][1].trim() : "";
  return { contentType };
}

function extractLivePhotoZip(zipFile, { destDir, key, resolveDestPath, keepCompanions, log }) {
  const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), "gphotos_lp_"));
  try {
    execFileSync("/usr/bin/unzip", ["-q", "-o", zipFile, "-d", tmpExtract], { timeout: 30000 });
    const entries = fs
      .readdirSync(tmpExtract, { withFileTypes: true })
      .filter(d => d.isFile() && !d.name.startsWith("."))
      .map(d => path.join(tmpExtract, d.name));
    if (!entries.length) {
      throw new Error(`Live Photo ZIP (${key}) 解压后为空`);
    }

    const parsedEntries = entries.map(fp => {
      const buf = fs.readFileSync(fp);
      const norm = normalizeFilenameForBuffer(path.basename(fp), buf, key);
      const isVideo = norm.detected.mime.startsWith("video/") || /\.(mov|mp4|m4v)$/i.test(norm.filename);
      return { srcPath: fp, buf, norm, isVideo };
    });

    // Prefer the still image as primary item; fall back to first entry if all are videos
    const primary = parsedEntries.find(e => !e.isVideo) || parsedEntries[0];
    const others = parsedEntries.filter(e => e !== primary);

    const writeEntry = entry => {
      const targetPath =
        typeof resolveDestPath === "function"
          ? resolveDestPath(entry.norm.filename, entry.norm.detected)
          : path.join(destDir, entry.norm.filename);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, entry.buf);
      return {
        filePath: targetPath,
        filename: path.basename(targetPath),
        size: entry.buf.length,
        detected: entry.norm.detected,
        renamedExt: entry.norm.renamedExt,
      };
    };

    const primaryOut = writeEntry(primary);
    const companionFiles = [];
    if (keepCompanions) {
      for (const comp of others) {
        companionFiles.push(writeEntry(comp));
      }
    }

    log(
      `已下载并解包 Live Photo: ${primaryOut.filename} (${primaryOut.size} B, format=${primaryOut.detected.format}${
        companionFiles.length
          ? `, +伴随文件 ${companionFiles.map(c => `${c.filename}(${c.size} B)`).join(", ")}`
          : ""
      })`
    );
    return { primaryOut, companionFiles };
  } finally {
    fs.rmSync(tmpExtract, { recursive: true, force: true });
  }
}

export async function downloadOriginal(
  page,
  key,
  {
    destDir,
    fallbackName = null,
    resolveDestPath = null,
    keepCompanions = false,
    retries = 2,
    timeoutMs = 90000,
    log = console.log,
  } = {}
) {
  if (!destDir) throw new Error("downloadOriginal requires destDir");
  fs.mkdirSync(destDir, { recursive: true });

  const info = await getDownloadInfo(page, key);
  if (info.err || !info.downloadUrl) {
    throw new Error(`无法获取原图下载链接 (${key}): ${info.err || "empty downloadUrl"}`);
  }

  let fetchedMeta = null;
  let buf = null;
  let directFile = null;
  let lastErr = null;

  // Path 1: Pre-signed video-downloads.googleusercontent.com URLs (videos & iPhone Live Photo ZIPs).
  // These block browser XHR/fetch via CORS, so download directly via curl (fast, zero browser RAM).
  if (isSignedDirectDownloadUrl(info.downloadUrl)) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gphotos_vd_"));
    const tmpOut = path.join(tmpDir, `${key}.bin`);
    try {
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = downloadViaCurlToFile(info.downloadUrl, tmpOut, { timeoutMs });
          const st = fs.statSync(tmpOut);
          if (st.size > 0) {
            fetchedMeta = { contentType: res.contentType };
            directFile = tmpOut;
            break;
          }
          lastErr = "empty direct download";
        } catch (e) {
          lastErr = String(e?.message || e);
        }
        if (attempt < retries) await page.waitForTimeout(600 * (attempt + 1));
      }

      if (!directFile) {
        throw new Error(`原图直链下载失败 (${key}): ${lastErr || "unknown error"}`);
      }

      const headBuf = Buffer.alloc(16);
      const fd = fs.openSync(directFile, "r");
      try {
        fs.readSync(fd, headBuf, 0, 16, 0);
      } finally {
        fs.closeSync(fd);
      }

      if (isZipBuffer(headBuf)) {
        const { primaryOut, companionFiles } = extractLivePhotoZip(directFile, {
          destDir,
          key,
          resolveDestPath,
          keepCompanions,
          log,
        });
        return {
          ...primaryOut,
          contentType: fetchedMeta?.contentType || "application/zip",
          livePhotoUnpacked: true,
          companionFiles,
          downloadInfo: info,
        };
      }

      buf = fs.readFileSync(directFile);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    // Path 2: Authenticated FIFE URLs (photos.fife.usercontent.google.com/...=s0-d-I).
    // Use an async browser-side fetch + short poll + chunked base64 transfer so downloads never hit
    // ego-browser's 15s per-evaluate timeout or large single-response IPC limits.
    for (let attempt = 0; attempt <= retries; attempt++) {
      const jobId = `dl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        await page.evaluate(
          ({ jobId, url, timeoutMs }) => {
            window.__gpDownloads = window.__gpDownloads || {};
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            const entry = { done: false, ok: false, status: 0, error: null, contentType: "", size: 0, b64: "", ctrl };
            window.__gpDownloads[jobId] = entry;
            (async () => {
              try {
                const r = await fetch(url, { credentials: "include", redirect: "follow", signal: ctrl.signal });
                entry.status = r.status;
                entry.contentType = r.headers.get("content-type") || "";
                if (!r.ok) {
                  entry.error = `HTTP ${r.status}`;
                  entry.done = true;
                  return;
                }
                const blob = await r.blob();
                entry.size = blob.size;
                if (!entry.contentType) entry.contentType = blob.type || "";
                const dataUrl = await new Promise((resolve, reject) => {
                  const fr = new FileReader();
                  fr.onload = () => resolve(fr.result);
                  fr.onerror = () => reject(fr.error || new Error("FileReader failed"));
                  fr.readAsDataURL(blob);
                });
                const s = String(dataUrl);
                const comma = s.indexOf(",");
                entry.b64 = comma >= 0 ? s.slice(comma + 1) : "";
                entry.ok = Boolean(entry.b64);
                if (!entry.ok) entry.error = "empty base64 payload";
                entry.done = true;
              } catch (e) {
                entry.error = String(e?.message || e);
                entry.done = true;
              } finally {
                clearTimeout(timer);
              }
            })();
            return true;
          },
          { jobId, url: info.downloadUrl, timeoutMs }
        );

        const deadline = Date.now() + timeoutMs + 5000;
        let state = null;
        while (Date.now() < deadline) {
          state = await page.evaluate(id => {
            const e = window.__gpDownloads?.[id];
            if (!e) return { missing: true };
            return {
              done: e.done,
              ok: e.ok,
              status: e.status,
              error: e.error,
              contentType: e.contentType,
              size: e.size,
              b64Len: e.b64 ? e.b64.length : 0,
            };
          }, jobId);
          if (state?.missing || state?.done) break;
          await page.waitForTimeout(350);
        }

        if (!state?.done) {
          lastErr = `download timed out after ${timeoutMs}ms`;
        } else if (!state.ok || !state.b64Len) {
          lastErr = state.error || `HTTP ${state.status}`;
        } else {
          // Read base64 in 2MB slices to avoid oversized CDP/IPC frames
          const CHUNK = 2 * 1024 * 1024;
          const parts = [];
          for (let off = 0; off < state.b64Len; off += CHUNK) {
            const slice = await page.evaluate(
              ({ id, off, len }) => {
                const e = window.__gpDownloads?.[id];
                return e?.b64 ? e.b64.slice(off, off + len) : "";
              },
              { id: jobId, off, len: CHUNK }
            );
            parts.push(slice);
          }
          buf = Buffer.from(parts.join(""), "base64");
          fetchedMeta = state;
        }
      } catch (e) {
        lastErr = String(e?.message || e);
      } finally {
        await page
          .evaluate(id => {
            const e = window.__gpDownloads?.[id];
            if (e) {
              try {
                if (!e.done && e.ctrl) e.ctrl.abort();
              } catch {}
              delete window.__gpDownloads[id];
            }
          }, jobId)
          .catch(() => {});
      }

      if (buf && buf.length > 0) break;
      if (attempt < retries) await page.waitForTimeout(600 * (attempt + 1));
    }
  }

  if (!buf || !buf.length) {
    throw new Error(`原图下载失败 (${key}): ${lastErr || "empty response"}`);
  }

  const norm = normalizeFilenameForBuffer(fallbackName || `${key}.bin`, buf, key);
  const filePath =
    typeof resolveDestPath === "function"
      ? resolveDestPath(norm.filename, norm.detected)
      : path.join(destDir, norm.filename);
  const finalName = path.basename(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  log(
    `已下载原图: ${finalName} (${buf.length} B, format=${norm.detected.format}${
      norm.renamedExt ? `, 修正扩展名 from ${fallbackName}` : ""
    })`
  );

  return {
    filePath,
    filename: finalName,
    size: buf.length,
    contentType: fetchedMeta?.contentType || "",
    detected: norm.detected,
    renamedExt: norm.renamedExt,
    livePhotoUnpacked: false,
    companionFiles: [],
    downloadInfo: info,
  };
}

/**
 * Execute a single Google Photos batchexecute RPC from inside the authenticated page.
 */
export async function callBatchRpc(page, rpcid, payload, { timeoutMs = 12000 } = {}) {
  return await page.evaluate(
    async ({ rpcid, payload, timeoutMs }) => {
      const g = window.WIZ_global_data || {};
      if (!g.SNlM0e || !g.FdrFJe || !g.cfb2h) {
        return { ok: false, err: "missing WIZ_global_data tokens" };
      }
      const req = JSON.stringify([[[rpcid, JSON.stringify(payload), null, "generic"]]]);
      const url =
        `https://photos.google.com/_/PhotosUi/data/batchexecute?rpcids=${encodeURIComponent(rpcid)}&source-path=%2F` +
        `&f.sid=${encodeURIComponent(g.FdrFJe)}&bl=${encodeURIComponent(g.cfb2h)}` +
        `&hl=en&soc-app=165&soc-platform=1&soc-device=1` +
        `&_reqid=${Math.floor(Math.random() * 900000) + 100000}&rt=c&at=${encodeURIComponent(g.SNlM0e)}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const r = await fetch(url, {
          method: "POST",
          credentials: "include",
          signal: ctrl.signal,
          headers: {
            "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
            "x-same-domain": "1",
          },
          body: "f.req=" + encodeURIComponent(req),
        });
        const txt = await r.text();
        let data = null;
        let rpcErr = null;
        for (const line of txt.split("\n")) {
          if (!line.startsWith("[[")) continue;
          try {
            const arr = JSON.parse(line);
            for (const item of arr) {
              if (!Array.isArray(item) || item[1] !== rpcid) continue;
              if (item[0] === "wrb.fr") {
                if (typeof item[2] === "string") {
                  data = JSON.parse(item[2]);
                } else if (item[5]) {
                  rpcErr = JSON.stringify(item[5]);
                }
              } else if (item[0] === "er") {
                rpcErr = JSON.stringify(item);
              }
            }
          } catch {}
        }
        if (rpcErr) return { ok: false, status: r.status, err: `${rpcid} rpc error: ${rpcErr}` };
        if (data === null) {
          return { ok: false, status: r.status, err: `${rpcid} empty response (http ${r.status})` };
        }
        return { ok: true, status: r.status, data };
      } catch (e) {
        return { ok: false, err: String(e.message || e) };
      } finally {
        clearTimeout(timer);
      }
    },
    { rpcid, payload, timeoutMs }
  );
}

/**
 * List all user albums via Z5xsfc pagination.
 */
export async function listAlbums(page, { maxPages = 30 } = {}) {
  const albums = [];
  const seen = new Set();
  let tok = null;
  for (let p = 0; p < maxPages; p++) {
    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await callBatchRpc(page, "Z5xsfc", [tok, null, null, null, 1, null, null, 100, [2], 5]);
      if (res.ok) break;
      lastErr = res.err;
      await page.waitForTimeout(500 * (attempt + 1));
    }
    if (!res?.ok) {
      throw new Error(`Z5xsfc 相册列表拉取失败 (page ${p + 1}): ${lastErr || res?.err}`);
    }
    const z = res.data;
    const list = Array.isArray(z?.[0]) ? z[0] : [];
    for (const a of list) {
      if (!Array.isArray(a) || !a[0] || seen.has(a[0])) continue;
      seen.add(a[0]);
      const obj = a.find(x => x && typeof x === "object" && !Array.isArray(x));
      const info = obj?.["72930366"] || (obj ? Object.values(obj)[0] : null);
      albums.push({
        key: a[0],
        title: typeof info?.[1] === "string" ? info[1] : "",
        count: typeof info?.[3] === "number" ? info[3] : null,
      });
    }
    tok = typeof z?.[1] === "string" && z[1] ? z[1] : null;
    if (!tok) break;
  }
  return albums;
}

/**
 * List all items inside a single album via snAcKc pagination.
 */
export async function listAlbumItems(page, albumKey, { maxPages = 80, startToken = null } = {}) {
  const items = [];
  let title = null;
  let tok = startToken;
  for (let p = 0; p < maxPages; p++) {
    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await callBatchRpc(page, "snAcKc", [albumKey, tok, null, null]);
      if (res.ok) break;
      lastErr = res.err;
      await page.waitForTimeout(500 * (attempt + 1));
    }
    if (!res?.ok) {
      throw new Error(`snAcKc 相册内容拉取失败 (${albumKey}, page ${p + 1}): ${lastErr || res?.err}`);
    }
    const sn = res.data;
    if (title == null && typeof sn?.[3]?.[1] === "string") {
      title = sn[3][1];
    }
    const arr = Array.isArray(sn?.[1]) ? sn[1] : [];
    for (const it of arr) {
      if (!Array.isArray(it) || !it[0]) continue;
      items.push({
        albumItemKey: it[0],
        ts: typeof it[2] === "number" ? it[2] : null,
        dedupKey: typeof it[3] === "string" ? it[3] : null,
        tzOffsetMs: typeof it[4] === "number" ? it[4] : null,
      });
    }
    tok = typeof sn?.[2] === "string" && sn[2] ? sn[2] : null;
    if (!tok || arr.length === 0) break;
  }
  return { albumKey, title, items };
}

/**
 * Collect dedupKeys across all given albums in small evaluate chunks (safe under 15s cap).
 */
export async function collectAllAlbumDedupKeys(
  page,
  albums,
  { chunkSize = 6, concurrency = 5, retries = 2, log = console.log } = {}
) {
  const dedupSet = new Set();
  const dedupByAlbumKey = new Map();
  let totalItems = 0;
  let pending = albums.slice();
  const failedMap = new Map();

  for (let attempt = 0; attempt <= retries && pending.length; attempt++) {
    const nextPending = [];
    for (let i = 0; i < pending.length; i += chunkSize) {
      const chunk = pending.slice(i, i + chunkSize);
      let chunkRes;
      try {
        chunkRes = await page.evaluate(
          async ({ chunk, concurrency }) => {
            const g = window.WIZ_global_data || {};
            if (!g.SNlM0e || !g.FdrFJe || !g.cfb2h) {
              return chunk.map(a => ({ key: a.key, title: a.title, err: "missing WIZ_global_data tokens" }));
            }
            const callSn = async (albumKey, tok) => {
              const req = JSON.stringify([[["snAcKc", JSON.stringify([albumKey, tok, null, null]), null, "generic"]]]);
              const url =
                `https://photos.google.com/_/PhotosUi/data/batchexecute?rpcids=snAcKc&source-path=%2F` +
                `&f.sid=${encodeURIComponent(g.FdrFJe)}&bl=${encodeURIComponent(g.cfb2h)}` +
                `&hl=en&soc-app=165&soc-platform=1&soc-device=1` +
                `&_reqid=${Math.floor(Math.random() * 900000) + 100000}&rt=c&at=${encodeURIComponent(g.SNlM0e)}`;
              const ctrl = new AbortController();
              const timer = setTimeout(() => ctrl.abort(), 8000);
              try {
                const r = await fetch(url, {
                  method: "POST",
                  credentials: "include",
                  signal: ctrl.signal,
                  headers: {
                    "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
                    "x-same-domain": "1",
                  },
                  body: "f.req=" + encodeURIComponent(req),
                });
                const txt = await r.text();
                for (const line of txt.split("\n")) {
                  if (!line.startsWith("[[")) continue;
                  try {
                    const arr = JSON.parse(line);
                    for (const item of arr) {
                      if (Array.isArray(item) && item[0] === "wrb.fr" && item[1] === "snAcKc" && item[2]) {
                        return { ok: true, data: JSON.parse(item[2]) };
                      }
                    }
                  } catch {}
                }
                return { ok: false, err: `snAcKc http ${r.status}` };
              } catch (e) {
                return { ok: false, err: String(e.message || e) };
              } finally {
                clearTimeout(timer);
              }
            };

            const out = new Array(chunk.length);
            let cursor = 0;
            const worker = async () => {
              while (true) {
                const idx = cursor++;
                if (idx >= chunk.length) break;
                const alb = chunk[idx];
                const dedups = [];
                let count = 0;
                let tok = null;
                let err = null;
                // Cap pages inside one evaluate to stay well below 15s; huge albums continue from Node
                for (let p = 0; p < 8; p++) {
                  const r = await callSn(alb.key, tok);
                  if (!r.ok) {
                    err = r.err;
                    break;
                  }
                  const sn = r.data;
                  const arr = Array.isArray(sn?.[1]) ? sn[1] : [];
                  for (const it of arr) {
                    count++;
                    if (typeof it?.[3] === "string" && it[3]) dedups.push(it[3]);
                  }
                  tok = typeof sn?.[2] === "string" && sn[2] ? sn[2] : null;
                  if (!tok || arr.length === 0) break;
                }
                out[idx] = { key: alb.key, title: alb.title, dedups, count, nextToken: tok, err };
              }
            };
            const n = Math.min(concurrency, chunk.length);
            await Promise.all(Array.from({ length: n }, () => worker()));
            return out;
          },
          { chunk, concurrency }
        );
      } catch (e) {
        log(`snAcKc chunk failed (attempt ${attempt + 1}): ${String(e.message || e)}`);
        for (const a of chunk) {
          failedMap.set(a.key, { key: a.key, title: a.title, err: String(e.message || e) });
          nextPending.push(a);
        }
        continue;
      }

      for (const r of chunkRes) {
        if (r.err) {
          failedMap.set(r.key, { key: r.key, title: r.title, err: r.err });
          nextPending.push({ key: r.key, title: r.title });
          continue;
        }
        const albSet = dedupByAlbumKey.get(r.key) || new Set();
        for (const d of r.dedups) {
          albSet.add(d);
          dedupSet.add(d);
        }
        totalItems += r.count;

        // If a very large album still has remaining pages, finish paginating from Node
        if (r.nextToken) {
          try {
            const rest = await listAlbumItems(page, r.key, { startToken: r.nextToken });
            for (const it of rest.items) {
              totalItems++;
              if (it.dedupKey) {
                albSet.add(it.dedupKey);
                dedupSet.add(it.dedupKey);
              }
            }
          } catch (e) {
            failedMap.set(r.key, { key: r.key, title: r.title, err: String(e.message || e) });
            nextPending.push({ key: r.key, title: r.title });
            continue;
          }
        }
        dedupByAlbumKey.set(r.key, albSet);
        failedMap.delete(r.key);
      }
    }
    pending = nextPending;
    if (pending.length) await page.waitForTimeout(600);
  }

  return {
    dedupSet,
    dedupByAlbumKey,
    totalItems,
    failedAlbums: [...failedMap.values()],
  };
}

/**
 * Paginate all items in the main timeline (archived=false) or Archive (archived=true) via lcxiM.
 */
export async function listLibraryItems(page, { archived = false, maxPages = 200 } = {}) {
  const items = [];
  const seenKeys = new Set();
  let tok = null;
  for (let p = 0; p < maxPages; p++) {
    const payload = archived ? [tok, null, null, null, 1, 2] : [tok, null, null, null, 1];
    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await callBatchRpc(page, "lcxiM", payload);
      if (res.ok) break;
      lastErr = res.err;
      await page.waitForTimeout(500 * (attempt + 1));
    }
    if (!res?.ok) {
      throw new Error(
        `lcxiM 媒体库拉取失败 (${archived ? "archive" : "main"}, page ${p + 1}): ${lastErr || res?.err}`
      );
    }
    const feed = res.data;
    const arr = Array.isArray(feed?.[0]) ? feed[0] : [];
    for (const it of arr) {
      if (!Array.isArray(it) || !it[0] || seenKeys.has(it[0])) continue;
      seenKeys.add(it[0]);
      items.push({
        key: it[0],
        ts: typeof it[2] === "number" ? it[2] : null,
        dedupKey: typeof it[3] === "string" ? it[3] : null,
        tzOffsetMs: typeof it[4] === "number" ? it[4] : null,
        uploadedTs: typeof it[5] === "number" ? it[5] : null,
        archived: Boolean(archived),
      });
    }
    tok = typeof feed?.[1] === "string" && feed[1] ? feed[1] : null;
    if (!tok || arr.length === 0) break;
  }
  return items;
}

/**
 * Create a new Google Photos album populated with initial mediaKeys via E1Cajb (PhotosAddToAlbum).
 * Proto _.iC: field 1 = mediaKeys[], field 2 = albumKey (null for create), field 3 = albumTitle.
 */
export async function createAlbumWithItems(page, title, mediaKeys) {
  if (!title || typeof title !== "string") throw new Error("createAlbumWithItems requires title");
  if (!Array.isArray(mediaKeys) || !mediaKeys.length) {
    throw new Error("createAlbumWithItems requires non-empty mediaKeys");
  }
  const res = await callBatchRpc(page, "E1Cajb", [mediaKeys, null, title], { timeoutMs: 14000 });
  if (!res.ok) {
    throw new Error(`创建相册 "${title}" 失败 (E1Cajb): ${res.err}`);
  }
  const d = res.data;
  const albumKey = typeof d?.[0] === "string" && d[0] ? d[0] : null;
  if (!albumKey) {
    throw new Error(`创建相册 "${title}" 未返回 albumKey: ${JSON.stringify(d).slice(0, 200)}`);
  }
  return {
    albumKey,
    addedItemKeys: Array.isArray(d?.[1]) ? d[1] : [],
    raw: d,
  };
}

/**
 * Add mediaKeys to an existing Google Photos album via E1Cajb (PhotosAddToAlbum).
 * Proto _.iC: field 1 = mediaKeys[], field 2 = albumKey.
 */
export async function addItemsToAlbumRpc(page, albumKey, mediaKeys) {
  if (!albumKey || typeof albumKey !== "string") throw new Error("addItemsToAlbumRpc requires albumKey");
  if (!Array.isArray(mediaKeys) || !mediaKeys.length) {
    throw new Error("addItemsToAlbumRpc requires non-empty mediaKeys");
  }
  const res = await callBatchRpc(page, "E1Cajb", [mediaKeys, albumKey], { timeoutMs: 14000 });
  if (!res.ok) {
    throw new Error(`加入相册 (${albumKey}) 失败 (E1Cajb): ${res.err}`);
  }
  const d = res.data;
  return {
    albumKey: (typeof d?.[0] === "string" && d[0]) || albumKey,
    addedItemKeys: Array.isArray(d?.[1]) ? d[1] : [],
    raw: d,
  };
}

/**
 * Delete one or more Google Photos albums via nV6Qv (PhotosWebRemoveCollections).
 * Proto _.JD: field 3 (_.jub) = repeated _.iub { field 1 = albumKey }.
 * Deleting an album removes ONLY the album container; photos remain in the library.
 */
export async function deleteAlbumRpc(page, albumKey) {
  if (!albumKey || typeof albumKey !== "string") {
    throw new Error("deleteAlbumRpc requires albumKey");
  }
  const res = await callBatchRpc(page, "nV6Qv", [null, null, [[albumKey]]], { timeoutMs: 14000 });
  if (!res.ok) {
    throw new Error(`删除相册 (${albumKey}) 失败 (nV6Qv): ${res.err}`);
  }
  return { albumKey, ok: true, raw: res.data };
}

/**
 * Remove one or more album items from their album via ycV3Nd (PhotosRemoveFromAlbum).
 * Payload: [albumItemKeys] where each key is the album-scoped item key returned by snAcKc.
 * Removing from an album keeps the photo intact in the library.
 */
export async function removeItemsFromAlbumRpc(page, albumItemKeys) {
  const keys = [...new Set((albumItemKeys || []).filter(k => typeof k === "string" && k.trim()))];
  if (!keys.length) {
    throw new Error("removeItemsFromAlbumRpc requires non-empty albumItemKeys");
  }
  const res = await callBatchRpc(page, "ycV3Nd", [keys], { timeoutMs: 14000 });
  if (!res.ok) {
    throw new Error(`从相册移除照片失败 (ycV3Nd): ${res.err}`);
  }
  return { removedItemKeys: keys, ok: true, raw: res.data };
}

