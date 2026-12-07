// 合并同名相册：把多余同名相册里的照片并入 count 最大的那个，然后删除多余相册容器（照片不删）。
// 用法: ego-browser nodejs < merge_duplicates.mjs
// 环境变量: GP_REPO（仓库根，默认 ~/Repositories/gphotos-cli）、GP_LIBRARY（媒体库清单，可选）
//
// 说明: 只处理「标题完全相同（trim 后）」的重复相册；合并前会复核每张照片确实已进入目标相册，
// 复核不通过则不删除。若两个相册内容完全相同（重复创建），合并后 count 不变，属正常。
import { pathToFileURL } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const REPO = process.env.GP_REPO || join(homedir(), "Repositories/gphotos-cli");
const BASE = REPO.replace(/\/$/, "") + "/src/gphotos_cli/js/";
const { metaAll, listAlbums, listAlbumItems, deleteAlbumRpc } = await import(pathToFileURL(BASE + "lib/rpc.mjs").href);
const { ensureAlbumAndAddKeys } = await import(pathToFileURL(BASE + "lib/album.mjs").href);

// dedupKey -> media key 映射（可选，加快解析；没有就走 albumItemKey 兜底）
const LIB_PATH = process.env.GP_LIBRARY || join(homedir(), ".cache/gphotos/realign/google_library.json");
const byDedup = new Map();
if (existsSync(LIB_PATH)) {
  const lib = JSON.parse(readFileSync(LIB_PATH, "utf8"));
  for (const it of lib.items || []) if (it.dedupKey) byDedup.set(it.dedupKey, it.key);
}

const tag = process.pid + "-" + Math.random().toString(36).slice(2, 6);
const task = await taskSpace(`Google 相册 (merge#${tag})`);
const page = task.page("p1");
const log = (...a) => console.log(...a);

async function ready() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await page.goto("https://photos.google.com/", { waitUntil: "commit", timeout: 45000 }); } catch (e) { log("goto:", e.message); }
    for (let i = 0; i < 45; i++) {
      const ok = await page.evaluate(() => { const g = window.WIZ_global_data || {}; return Boolean(g.SNlM0e && g.FdrFJe && g.cfb2h); }).catch(() => false);
      if (ok) return true;
      await page.waitForTimeout(1000);
    }
  }
  return false;
}

try {
  if (!(await ready())) throw new Error("photos page not ready");
  const albums = await listAlbums(page);
  const groups = new Map();
  for (const a of albums) {
    const t = (a.title || "").trim();
    if (!t) continue;
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(a);
  }
  const dups = [...groups.entries()].filter(([, list]) => list.length > 1);
  log("DUP_GROUPS " + JSON.stringify(dups.map(([t, l]) => [t, l.map(a => a.count)])));
  const report = [];
  for (const [title, list] of dups) {
    list.sort((x, y) => (y.count ?? 0) - (x.count ?? 0));
    const primary = list[0];
    for (const extra of list.slice(1)) {
      log(`\n=== ${title}: 合并 ${extra.count} 张 (${extra.key}) -> ${primary.count} 张 (${primary.key}) ===`);
      const { items } = await listAlbumItems(page, extra.key);
      const keys = [];
      let unresolved = 0;
      for (const it of items) {
        const k = (it.dedupKey && byDedup.get(it.dedupKey)) || it.albumItemKey;
        if (!k) unresolved++; else keys.push(k);
      }
      log(`  拉取 ${items.length} 张, 可并入 ${keys.length}, 未解析 ${unresolved}`);
      let added = 0;
      if (keys.length) {
        const res = await ensureAlbumAndAddKeys(page, title, keys, { batchSize: 100, log: m => log("  " + m) });
        added = res.addedCount;
      }
      let verified = 0;
      if (keys.length) {
        const { byKey } = await metaAll(page, keys, { chunkSize: 8, concurrency: 8 });
        for (const [, m] of byKey) if ((m.albums || []).includes(title)) verified++;
      }
      log(`  复核 ${verified}/${keys.length}`);
      if (verified !== keys.length) {
        report.push({ title, extra: extra.key, merged: added, verified, deleted: false, reason: "verify failed" });
        continue;
      }
      await deleteAlbumRpc(page, extra.key);
      log(`  已删除多余相册容器 ${extra.key}`);
      report.push({ title, extra: extra.key, merged: added, verified, deleted: true });
    }
  }
  const after = await listAlbums(page);
  const counts = new Map();
  for (const a of after) { const t = (a.title || "").trim(); counts.set(t, (counts.get(t) || 0) + 1); }
  const left = [...counts.entries()].filter(([, n]) => n > 1);
  log("\nTOTAL_ALBUMS " + after.length);
  log("REMAINING_DUPS " + JSON.stringify(left));
  for (const [t] of left) log("  " + t + " -> " + JSON.stringify(after.filter(a => (a.title || "").trim() === t).map(a => a.count)));
  log("REPORT " + JSON.stringify(report));
} catch (e) {
  log("FATAL " + String((e && e.message) || e));
}
await task.finish({ keep: [] }).catch(() => {});
