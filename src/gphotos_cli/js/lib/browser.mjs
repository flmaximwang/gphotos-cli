import { labelDate } from "./config.mjs";
import { AuthHandoffError, handleAuthHandoff } from "./session.mjs";

export const PHOTOS_HOME_URL = "https://photos.google.com/";

export function isPhotosOrigin(url) {
  return /^https:\/\/photos\.google\.com(\/|$)/i.test(String(url || ""));
}

export function isPhotosFeedUrl(url) {
  return /^https:\/\/photos\.google\.com\/?(\?.*|#.*)?$/i.test(String(url || ""));
}

export function isGoogleLoginUrl(url) {
  return /accounts\.google\.com/i.test(String(url || ""));
}

export function isUnresponsiveError(err) {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err);
  return (
    code === "EGO_PAGE_UNRESPONSIVE" ||
    code === "EGO_PAGE_EVALUATION_TIMED_OUT" ||
    /EGO_PAGE_UNRESPONSIVE|EGO_PAGE_EVALUATION_TIMED_OUT/i.test(msg)
  );
}

export async function getPageUrl(page) {
  if (!page || typeof page.url !== "function") return "";
  try {
    return String((await page.url()) || "");
  } catch {
    return "";
  }
}

export async function dismissOverlays(page) {
  if (!page) return;
  try {
    if (page.keyboard && typeof page.keyboard.press === "function") {
      await page.keyboard.press("Escape");
    } else if (typeof page.press === "function") {
      await page.press("body", "Escape");
    }
  } catch {
    // Best-effort modal dismissal must never break commands
  }
}

export async function hasWizTokens(page) {
  try {
    return Boolean(
      await page.evaluate(() => {
        const g = window.WIZ_global_data || {};
        return Boolean(g.SNlM0e && g.FdrFJe && g.cfb2h);
      })
    );
  } catch {
    return false;
  }
}

export async function gotoWithRecovery(
  page,
  url,
  { waitUntil = "domcontentloaded", timeout = 60000, log = () => {} } = {}
) {
  try {
    return await page.goto(url, { waitUntil, timeout });
  } catch (err) {
    if (!isUnresponsiveError(err)) throw err;
    log(`page unresponsive during goto(${url}); retrying cleanly once…`);
    await dismissOverlays(page);
    return await page.goto(url, { waitUntil, timeout });
  }
}

export async function waitFor(
  page,
  fn,
  { timeoutMs = 15000, intervalMs = 300, desc = "condition" } = {}
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await page.waitForTimeout(intervalMs);
  }
  throw new Error(`timeout waiting for ${desc} (${timeoutMs}ms)`);
}

async function raiseLoginRequired(sessionCtx, log) {
  if (sessionCtx && !sessionCtx.ephemeral) {
    const handoff = await handleAuthHandoff({ ...sessionCtx, log });
    throw new AuthHandoffError(
      handoff.handedOff
        ? `Google 账号需要重新登录或 2FA 验证（已将 TaskSpace ${handoff.spaceId} 交由用户操作；完成后继续使用 --space ${handoff.spaceId} 即可自动接管）`
        : "Google 账号未登录（已跳转至登录页）",
      { spaceId: handoff.spaceId, handedOff: handoff.handedOff }
    );
  }
  throw new Error("Google 账号未登录（已跳转至登录页）");
}

export async function ensurePhotosPage(
  page,
  {
    requireFeed = false,
    forceReload = false,
    sessionCtx = null,
    log = () => {},
  } = {}
) {
  const ctx = sessionCtx || page?._gphotosSession || null;
  const currentUrl = await getPageUrl(page);

  if (isGoogleLoginUrl(currentUrl)) {
    await raiseLoginRequired(ctx, log);
  }

  if (!forceReload && isPhotosOrigin(currentUrl)) {
    await dismissOverlays(page);
    if (!requireFeed) {
      if (await hasWizTokens(page)) {
        return { reused: true, url: currentUrl };
      }
    } else if (isPhotosFeedUrl(currentUrl)) {
      try {
        const ready = await page.evaluate(() => {
          const g = window.WIZ_global_data || {};
          return {
            url: location.href,
            hasWiz: Boolean(g.SNlM0e && g.FdrFJe && g.cfb2h),
            photos: document.querySelectorAll('a[href*="/photo/"]').length,
            checkboxes: document.querySelectorAll('[role="checkbox"]').length,
          };
        });
        if (isGoogleLoginUrl(ready.url)) {
          await raiseLoginRequired(ctx, log);
        }
        if (ready.hasWiz && ready.photos > 0 && ready.checkboxes > 0) {
          await scrollGrid(page, -1e9).catch(() => {});
          return { reused: true, url: ready.url };
        }
      } catch (err) {
        if (err instanceof AuthHandoffError) throw err;
        if (!isUnresponsiveError(err)) {
          log(`warm feed check failed, reloading: ${err.message || err}`);
        }
      }
    }
  }

  await gotoWithRecovery(page, PHOTOS_HOME_URL, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
    log,
  });

  await waitFor(
    page,
    async () => {
      const info = await page.evaluate(() => {
        const g = window.WIZ_global_data || {};
        return {
          url: location.href,
          hasWiz: Boolean(g.SNlM0e && g.FdrFJe && g.cfb2h),
          photos: document.querySelectorAll('a[href*="/photo/"]').length,
          checkboxes: document.querySelectorAll('[role="checkbox"]').length,
        };
      });
      if (isGoogleLoginUrl(info.url)) {
        await raiseLoginRequired(ctx, log);
      }
      if (requireFeed) {
        return info.photos > 0 && info.checkboxes > 0;
      }
      return info.hasWiz || (info.photos > 0 && info.checkboxes > 0);
    },
    { timeoutMs: 25000, intervalMs: 500, desc: requireFeed ? "photos feed render" : "photos rpc ready" }
  );

  return { reused: false, url: (await getPageUrl(page)) || PHOTOS_HOME_URL };
}

export async function ensureRpcReady(page, opts = {}) {
  const options = typeof opts === "function" ? { log: opts } : opts || {};
  return await ensurePhotosPage(page, { requireFeed: false, ...options });
}

export async function loadFeed(page, opts = {}) {
  const options = typeof opts === "function" ? { log: opts } : opts || {};
  return await ensurePhotosPage(page, { requireFeed: true, ...options });
}

export async function collectTiles(page) {
  return await page.evaluate(() => {
    const out = [];
    for (const a of document.querySelectorAll('a[href*="/photo/"]')) {
      const m = (a.getAttribute("href") || "").match(/\/photo\/([A-Za-z0-9_-]+)/);
      if (!m) continue;
      const key = m[1];
      const label = a.getAttribute("aria-label") || "";
      let p = a.parentElement;
      let depth = 0;
      let hasCb = false;
      while (p && depth < 4) {
        if (p.querySelectorAll('[role="checkbox"]').length === 1) {
          hasCb = true;
          break;
        }
        p = p.parentElement;
        depth++;
      }
      if (!hasCb) continue;
      out.push({ key, label });
    }
    return out;
  });
}

// Google Photos 主网格是虚拟列表：文档本身不滚动，真正可滚的是内层 c-wiz 容器。
export async function scrollGrid(page, delta) {
  return await page.evaluate(arg => {
    const pick = () => {
      let best = null;
      for (const e of document.querySelectorAll("*")) {
        if (e.scrollHeight > e.clientHeight + 1000 && e.clientHeight > 300) {
          if (!best || e.scrollHeight > best.scrollHeight) best = e;
        }
      }
      return best;
    };
    const sc = pick();
    if (!sc) {
      window.scrollBy(0, arg);
      return null;
    }
    sc.scrollTop = sc.scrollTop + arg;
    return { top: sc.scrollTop, height: sc.scrollHeight, client: sc.clientHeight };
  }, delta);
}

export async function scanFeed(page, cutoff, { maxScan = 400 } = {}) {
  const seen = new Map();
  let stale = 0;
  let lastCount = 0;
  let atEnd = 0;

  for (let i = 0; i < 160; i++) {
    const tiles = await collectTiles(page);
    for (const t of tiles) {
      if (!seen.has(t.key)) seen.set(t.key, t);
    }
    if (seen.size >= maxScan) break;

    const dates = tiles.map(t => labelDate(t.label)).filter(Boolean);
    const oldestVisible = dates.length ? Math.min(...dates) : Infinity;
    const scrollInfo = await scrollGrid(page, 2200);

    if (seen.size === lastCount) {
      if (scrollInfo && scrollInfo.top >= scrollInfo.height - scrollInfo.client - 400) {
        if (++atEnd >= 3) break;
      } else if (++stale >= 6) {
        break;
      }
    } else {
      stale = 0;
      atEnd = 0;
    }
    lastCount = seen.size;

    if (oldestVisible < cutoff && dates.length > 0) break;
    await page.waitForTimeout(900);
  }
  return [...seen.values()];
}

// 相册链接：/album/<id>（旧版 /share/<id> 共享相册不处理）
export async function openAlbumByName(page, name, log = console.log) {
  await dismissOverlays(page);
  await gotoWithRecovery(page, "https://photos.google.com/albums", {
    waitUntil: "domcontentloaded",
    timeout: 60000,
    log,
  });
  if (isGoogleLoginUrl(await getPageUrl(page))) {
    await raiseLoginRequired(page?._gphotosSession || null, log);
  }
  await waitFor(
    page,
    () => page.evaluate(() => !!document.querySelector('a[href*="/album/"]')),
    { timeoutMs: 30000, desc: "albums list" }
  );

  const clicked = await page.evaluate(nm => {
    const norm = s => String(s || "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
    const kw = norm(nm);
    const links = [...document.querySelectorAll('a[href*="/album/"]')];
    const hit = links.find(a => {
      const t = norm(a.innerText) || norm(a.getAttribute("aria-label"));
      return t && t.includes(kw);
    });
    if (!hit) return null;
    hit.click();
    return (hit.getAttribute("href") || "").slice(0, 80);
  }, name);

  if (!clicked) throw new Error(`未找到相册：${name}`);
  log(`已打开相册 ${name} -> ${clicked}`);

  await waitFor(
    page,
    () => page.evaluate(() => document.querySelectorAll('a[href*="/photo/"]').length > 0),
    { timeoutMs: 30000, desc: "album grid" }
  );
  await page.waitForTimeout(1200);
  return clicked;
}

export async function collectAlbumKeys(page, max = 2000) {
  const seen = new Set();
  await scrollGrid(page, -1e9);
  await page.waitForTimeout(600);
  let last = 0;
  let stale = 0;

  for (let pass = 0; pass < 80 && seen.size < max; pass++) {
    const ks = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/photo/"]')]
        .map(a => ((a.getAttribute("href") || "").match(/\/photo\/([A-Za-z0-9_-]+)/) || [])[1])
        .filter(Boolean)
    );
    ks.forEach(k => seen.add(k));
    if (seen.size >= max) break;
    const info = await scrollGrid(page, 2200);
    if (seen.size === last) {
      if (++stale >= 4) break;
    } else {
      stale = 0;
    }
    last = seen.size;
    if (info && info.top >= info.height - info.client - 200) break;
    await page.waitForTimeout(700);
  }
  return [...seen].slice(0, max);
}
