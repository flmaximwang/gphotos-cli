// 按 realign_plan.json 把照片补进（必要时新建）同名相册 —— 全 RPC，无 DOM 点击。
// 用法: ego-browser nodejs < apply_plan.mjs
// 环境变量: GP_REPO / GP_DATA_DIR / GP_ONLY（| 分隔相册名子串）/ GP_LIMIT
import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const REPO = process.env.GP_REPO || join(homedir(), "Repositories/gphotos-cli");
const BASE = REPO.replace(/\/$/, "") + "/src/gphotos_cli/js/";
const { metaAll, listAlbums } = await import(pathToFileURL(BASE + "lib/rpc.mjs").href);
const { ensureAlbumAndAddKeys } = await import(pathToFileURL(BASE + "lib/album.mjs").href);

const S = (process.env.GP_DATA_DIR || join(homedir(), ".cache/gphotos/realign")) + "/";
const PLAN = JSON.parse(readFileSync(S + "realign_plan.json", "utf8"));
const PROGRESS_PATH = S + "realign_progress.json";
const progress = existsSync(PROGRESS_PATH) ? JSON.parse(readFileSync(PROGRESS_PATH, "utf8")) : {};
const only = (process.env.GP_ONLY || "").split("|").filter(Boolean);
const limit = Number(process.env.GP_LIMIT || 0);

// Apple 相册名 -> Google 相册名（避免与既有主题相册重复；按需增补）
const TITLE_MAP = { 实验室: "📌 实验室" };
const targetOf = name => TITLE_MAP[name] || name;

const tag = process.pid + "-" + Math.random().toString(36).slice(2, 6);
const task = await taskSpace(`Google 相册 (realign#${tag})`);
const page = task.page("p1");
const log = m => console.log(m);
const save = () => writeFileSync(PROGRESS_PATH, JSON.stringify(progress, null, 1));

try {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await page.goto("https://photos.google.com/", { waitUntil: "commit", timeout: 45000 });
    } catch (e) {
      log(`goto attempt ${attempt}: ${String(e.message || e)}`);
    }
    let ready = false;
    for (let i = 0; i < 45; i++) {
      const ok = await page
        .evaluate(() => {
          const g = window.WIZ_global_data || {};
          return Boolean(g.SNlM0e && g.FdrFJe && g.cfb2h);
        })
        .catch(() => false);
      if (ok) { ready = true; break; }
      await page.waitForTimeout(1000);
    }
    if (ready) { log("页面就绪"); break; }
  }
  log(`现有相册 ${(await listAlbums(page)).length} 个`);
  let done = 0;
  for (const plan of PLAN.plans) {
    if (only.length && !only.some(o => plan.album.includes(o))) continue;
    if (progress[plan.album]?.status === "ok") { log(`跳过（已完成）${plan.album}`); continue; }
    if (limit && done >= limit) break;
    const keys = plan.keys.map(k => k.key);
    const title = targetOf(plan.album);
    log(`\n=== ${plan.album}${title !== plan.album ? " -> " + title : ""} · 补 ${keys.length} 张 ===`);
    let res;
    try {
      res = await ensureAlbumAndAddKeys(page, title, keys, { batchSize: 100, log });
      log(`RPC 完成: created=${res.created} added=${res.addedCount}/${res.requestedCount} failedBatches=${res.failedBatches.length}`);
    } catch (e) {
      log(`失败: ${String(e.message || e)}`);
      progress[plan.album] = { status: "error", error: String(e.message || e), requested: keys.length, at: new Date().toISOString() };
      save(); done++; continue;
    }
    const sample = keys.length > 20 ? keys.slice(0, 20) : keys;
    let verified = 0;
    try {
      const { byKey } = await metaAll(page, sample, { chunkSize: 8, concurrency: 8 });
      for (const [, m] of byKey) if ((m.albums || []).includes(title)) verified++;
    } catch (e) {
      log(`复核元数据失败: ${String(e.message || e)}`);
    }
    log(`复核: ${verified}/${sample.length} 已在「${title}」`);
    progress[plan.album] = {
      status: verified >= sample.length * 0.95 ? "ok" : "partial",
      title, requested: keys.length, sample: sample.length,
      added: res.addedCount, verified, created: res.created,
      at: new Date().toISOString(),
    };
    save(); done++;
  }
} catch (e) {
  log("FATAL " + String((e && e.message) || e));
}
console.log("RESULT " + JSON.stringify({ albums: Object.keys(progress).length }));
await task.finish({ keep: [] }).catch(() => {});
