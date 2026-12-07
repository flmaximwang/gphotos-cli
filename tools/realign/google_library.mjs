// Google 全库清单（主时间线 + 归档）：lcxiM 列表 + fDcn4b 元数据，含失败重试。
// 用法: ego-browser nodejs < google_library.mjs   （stdout 到进程结束才落盘，长跑请用 background + 日志）
// 环境变量: GP_DATA_DIR（默认 ~/.cache/gphotos/realign）
import { pathToFileURL } from "node:url";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ego-browser nodejs 走 stdin 时 import.meta.url 不可靠（//[eval2]），必须用绝对路径。
const REPO = process.env.GP_REPO || join(homedir(), "Repositories/gphotos-cli");
const BASE = REPO.replace(/\/$/, "") + "/src/gphotos_cli/js/";
if (!existsSync(BASE + "lib/rpc.mjs")) {
  throw new Error(`找不到 ${BASE}lib/rpc.mjs，请设置 GP_REPO 指向 gphotos-cli 仓库根目录`);
}
const { metaAll, listLibraryItems } = await import(pathToFileURL(BASE + "lib/rpc.mjs").href);

const DIR = process.env.GP_DATA_DIR || join(homedir(), ".cache/gphotos/realign");
mkdirSync(DIR, { recursive: true });
const OUT = join(DIR, "google_library.json");
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

async function ensureReady(page) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await page.goto("https://photos.google.com/", { waitUntil: "commit", timeout: 45000 });
    } catch (e) {
      log(`goto attempt ${attempt}: ${String(e.message || e)}`);
    }
    for (let i = 0; i < 45; i++) {
      const st = await page
        .evaluate(() => {
          const g = window.WIZ_global_data || {};
          return { n: document.querySelectorAll('a[href*="/photo/"]').length, wiz: Boolean(g.SNlM0e && g.FdrFJe && g.cfb2h) };
        })
        .catch(() => null);
      if (st && st.wiz) {
        log(`ready attempt=${attempt} wait=${i}s tiles=${st.n}`);
        return;
      }
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  throw new Error("photos page not ready");
}

const tag = process.pid + "-" + Math.random().toString(36).slice(2, 6);
const task = await taskSpace(`Google 相册 (realign#${tag})`);
const page = task.page("p1");
const out = { generatedAt: new Date().toISOString(), main: 0, archived: 0, metaOk: 0, failedKeys: [], items: [], err: null };
try {
  await ensureReady(page);
  const main = await listLibraryItems(page, { archived: false, maxPages: 500 });
  log(`main=${main.length}`);
  const arch = await listLibraryItems(page, { archived: true, maxPages: 500 });
  log(`archive=${arch.length}`);
  out.main = main.length;
  out.archived = arch.length;
  const byKeyLib = new Map([...main, ...arch].map(x => [x.key, x]));
  const keys = [...byKeyLib.keys()];

  const collected = new Map();
  let pending = keys;
  for (let pass = 0; pass < 3 && pending.length; pass++) {
    const { byKey, failed } = await metaAll(page, pending, { chunkSize: 8, concurrency: 8, log });
    for (const [k, v] of byKey) collected.set(k, v);
    pending = failed;
    log(`pass ${pass + 1}: ok=${byKey.size} failed=${failed.length} total=${collected.size}`);
    if (pending.length) await page.waitForTimeout(1500);
  }
  out.metaOk = collected.size;
  out.failedKeys = pending;
  for (const [key, m] of collected) {
    const lib = byKeyLib.get(key) || {};
    out.items.push({
      key,
      name: m.name || null,
      ts: m.ts ?? lib.ts ?? null,
      lat: m.lat ?? null,
      lng: m.lng ?? null,
      albums: m.albums || [],
      archived: Boolean(lib.archived),
      uploadedTs: lib.uploadedTs ?? null,
    });
  }
  writeFileSync(OUT, JSON.stringify(out));
  log(`written ${OUT}`);
} catch (e) {
  out.err = String((e && e.message) || e);
  log("ERR " + out.err);
}
log("RESULT " + JSON.stringify({ main: out.main, archived: out.archived, metaOk: out.metaOk, failed: out.failedKeys.length, err: out.err }));
await task.finish({ keep: [] }).catch(() => {});
