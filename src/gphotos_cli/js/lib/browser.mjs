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

export async function dismissOverlays(page, { maxRounds = 3 } = {}) {
  if (!page) return { hadOverlay: false, remainingOverlay: false };
  const pressEscape = async () => {
    if (page.keyboard && typeof page.keyboard.press === "function") {
      await page.keyboard.press("Escape");
    } else if (typeof page.press === "function") {
      await page.press("body", "Escape");
    }
  };
  const inspectOverlays = async () => {
    if (typeof page.evaluate !== "function") return null;
    try {
      return await page.evaluate(() => {
        if (typeof document === "undefined") return null;
        const isVis = el => {
          const r =
            typeof el.getBoundingClientRect === "function"
              ? el.getBoundingClientRect()
              : { width: 1, height: 1 };
          return r.width > 0 && r.height > 0;
        };
        const dialogs = [
          ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
        ].filter(isVis);
        const menus = [...document.querySelectorAll('[role="menu"], [role="listbox"]')].filter(
          isVis
        );
        return {
          hasOverlay: dialogs.length > 0 || menus.length > 0,
          dialogCount: dialogs.length,
          menuCount: menus.length,
        };
      });
    } catch {
      return null;
    }
  };

  try {
    let state = await inspectOverlays();
    // Minimal page mock (no real DOM): preserve single best-effort Escape press
    if (state == null) {
      await pressEscape();
      return { hadOverlay: false, remainingOverlay: false, fallbackPressed: true };
    }
    if (!state.hasOverlay) {
      return { hadOverlay: false, remainingOverlay: false };
    }

    for (let round = 0; round < maxRounds && state?.hasOverlay; round++) {
      await pressEscape();
      if (typeof page.waitForTimeout === "function") {
        await page.waitForTimeout(200);
      }
      state = await inspectOverlays();
      if (!state || !state.hasOverlay) {
        return { hadOverlay: true, remainingOverlay: false };
      }

      // Click explicit non-destructive dismiss buttons inside open dialogs
      await page
        .evaluate(() => {
          const isVis = el => {
            const r =
              typeof el.getBoundingClientRect === "function"
                ? el.getBoundingClientRect()
                : { width: 1, height: 1 };
            return r.width > 0 && r.height > 0;
          };
          const dlgs = [
            ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
          ].filter(isVis);
          let clicked = false;
          for (const dlg of dlgs) {
            const btns = [...dlg.querySelectorAll('button, [role="button"]')].filter(isVis);
            const safeBtn = btns.find(b => {
              const candidates = [
                b.innerText || "",
                b.getAttribute("aria-label") || "",
                b.getAttribute("title") || "",
              ]
                .map(x => x.replace(/\s+/g, " ").trim())
                .filter(Boolean);
              if (
                candidates.some(c =>
                  /delete|trash|remove|confirm|确定|删除|移到回收站|移至回收站/i.test(c)
                )
              ) {
                return false;
              }
              return candidates.some(c =>
                /^(cancel|close|got it|no|dismiss|back|取消|关闭|知道了|返回|暂不|以后再说)$/i.test(
                  c
                )
              );
            });
            if (safeBtn) {
              safeBtn.click();
              clicked = true;
            }
          }
          if (!clicked) {
            const menus = [...document.querySelectorAll('[role="menu"], [role="listbox"]')].filter(
              isVis
            );
            if (menus.length > 0 && document.body && typeof document.body.click === "function") {
              document.body.click();
            }
          }
          return clicked;
        })
        .catch(() => false);

      if (typeof page.waitForTimeout === "function") {
        await page.waitForTimeout(200);
      }
      state = await inspectOverlays();
    }
    return {
      hadOverlay: true,
      remainingOverlay: Boolean(state?.hasOverlay),
    };
  } catch {
    // Best-effort modal dismissal must never break commands
    return { hadOverlay: false, remainingOverlay: false };
  }
}

export async function countSelected(page) {
  if (!page || typeof page.evaluate !== "function") return 0;
  try {
    const n = await page.evaluate(() => {
      if (typeof document === "undefined") return 0;
      return [...document.querySelectorAll('[role="checkbox"]')].filter(
        e => e.getAttribute("aria-checked") === "true"
      ).length;
    });
    return Number(n) || 0;
  } catch {
    return 0;
  }
}

export async function getSelectedKeys(page) {
  if (!page || typeof page.evaluate !== "function") return null;
  try {
    return await page.evaluate(() => {
      if (typeof document === "undefined") return null;
      const selectedKeys = [];
      const visibleKeys = [];
      const seenSel = new Set();
      const seenVis = new Set();
      for (const a of document.querySelectorAll('a[href*="/photo/"]')) {
        const m = (a.getAttribute("href") || "").match(/\/photo\/([A-Za-z0-9_-]+)/);
        if (!m) continue;
        const key = m[1];
        if (!seenVis.has(key)) {
          seenVis.add(key);
          visibleKeys.push(key);
        }
        let p = a.parentElement;
        let depth = 0;
        let cb = null;
        while (p && depth < 4) {
          const cbs = p.querySelectorAll('[role="checkbox"]');
          if (cbs.length === 1) {
            cb = cbs[0];
            break;
          }
          p = p.parentElement;
          depth++;
        }
        if (cb && cb.getAttribute("aria-checked") === "true" && !seenSel.has(key)) {
          seenSel.add(key);
          selectedKeys.push(key);
        }
      }
      const totalChecked = [...document.querySelectorAll('[role="checkbox"]')].filter(
        e => e.getAttribute("aria-checked") === "true"
      ).length;
      return { selectedKeys, visibleKeys, totalChecked };
    });
  } catch {
    return null;
  }
}

export async function clearSelection(page, { maxRounds = 3 } = {}) {
  if (!page || typeof page.evaluate !== "function") {
    return { cleared: true, before: 0, remaining: 0 };
  }
  try {
    const before = await countSelected(page);
    if (before === 0) {
      return { cleared: true, before: 0, remaining: 0 };
    }

    let remaining = before;
    for (let round = 0; round < maxRounds && remaining > 0; round++) {
      // 1) Prefer clicking top-bar Clear selection button
      const clickedClear = await page
        .evaluate(() => {
          const isVisTop = el => {
            const r =
              typeof el.getBoundingClientRect === "function"
                ? el.getBoundingClientRect()
                : { width: 1, height: 1, top: 20 };
            return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 120;
          };
          const btn = [...document.querySelectorAll('button, [role="button"]')].find(el => {
            if (!isVisTop(el)) return false;
            const lbl = (
              el.getAttribute("aria-label") ||
              el.getAttribute("data-tooltip") ||
              el.innerText ||
              ""
            ).trim();
            return /clear selection|取消选择|清除所选/i.test(lbl);
          });
          if (!btn) return false;
          btn.click();
          return true;
        })
        .catch(() => false);

      if (clickedClear && typeof page.waitForTimeout === "function") {
        await page.waitForTimeout(200);
        remaining = await countSelected(page);
        if (remaining === 0) break;
      }

      // 2) Fallback: uncheck checked checkboxes directly
      await page
        .evaluate(() => {
          const checked = [...document.querySelectorAll('[role="checkbox"]')].filter(
            e => e.getAttribute("aria-checked") === "true"
          );
          for (const cb of checked) cb.click();
          return checked.length;
        })
        .catch(() => 0);

      if (typeof page.waitForTimeout === "function") {
        await page.waitForTimeout(200);
      }
      remaining = await countSelected(page);
      if (remaining === 0) break;

      // 3) Last resort: press Escape only if no modal is open
      const hasDlg = await page
        .evaluate(
          () =>
            document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length > 0
        )
        .catch(() => false);
      if (!hasDlg && page.keyboard && typeof page.keyboard.press === "function") {
        await page.keyboard.press("Escape").catch(() => {});
        if (typeof page.waitForTimeout === "function") {
          await page.waitForTimeout(200);
        }
        remaining = await countSelected(page);
      }
    }

    return { cleared: remaining === 0, before, remaining };
  } catch {
    return { cleared: false, before: 0, remaining: -1 };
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

export async function handleLoginRedirect(page, log = () => {}) {
  const ctx = page?._gphotosSession || null;
  await raiseLoginRequired(ctx, log);
}

export async function detectPhotoPageState(page, { requireInfoControl = false, requireMoreOptions = false } = {}) {
  return await page.evaluate(
    ({ reqInfo, reqMore }) => {
      if (/accounts\.google\.com/i.test(location.href)) return "LOGIN";
      const title = document.title || "";
      if (/404|can't find|couldn't find|找不到/i.test(title)) return "NOT_FOUND";

      const hasMore = [...document.querySelectorAll('button, [role="button"]')].some(el => {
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
      const hasInfo = !!document.querySelector(
        'button[aria-label="Open info"], button[aria-label="Close info"], button[aria-label="打开信息"], button[aria-label="关闭信息"], [aria-label^="Date taken"], textarea[aria-label="Description"], textarea[aria-label="说明"]'
      );
      const hasTrash = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].some(el => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
        return /move to trash|^delete$|移到回收站|移至回收站|删除/i.test(
          (el.getAttribute("aria-label") || "").trim()
        );
      });
      const hasPhotoUi = hasMore || hasInfo || hasTrash;
      const bodyText = (document.body?.innerText || "").slice(0, 1500);
      if (
        !hasPhotoUi &&
        /\b404\b|can't find photo|couldn't find|photo not found|item not found|page not found|找不到该照片|找不到照片|此照片不存在|无法找到/i.test(
          bodyText
        )
      ) {
        return "NOT_FOUND";
      }
      if (reqMore) return hasMore ? "READY" : null;
      if (reqInfo) return hasInfo ? "READY" : null;
      return hasPhotoUi ? "READY" : null;
    },
    { reqInfo: requireInfoControl, reqMore: requireMoreOptions }
  );
}

export async function recoverPageAfterError(
  page,
  { sessionCtx = null, isUnresponsive = false, log = () => {} } = {}
) {
  if (!page) return { recovered: false, url: "" };
  const ctx = sessionCtx || page?._gphotosSession || null;

  if (isUnresponsive) {
    try {
      await dismissOverlays(page);
      await gotoWithRecovery(page, PHOTOS_HOME_URL, { log });
      await clearSelection(page).catch(() => {});
      const finalUrl = await getPageUrl(page);
      if (isGoogleLoginUrl(finalUrl)) {
        if (ctx && !ctx.ephemeral) await handleAuthHandoff({ ...ctx, log }).catch(() => {});
        return { recovered: false, needsLogin: true, url: finalUrl };
      }
      return { recovered: true, url: finalUrl };
    } catch (recErr) {
      log(
        `页面恢复失败（持续无响应: ${recErr?.message || recErr}）；建议执行 gphotos close${
          ctx?.spaceId != null ? ` --space ${ctx.spaceId}` : ""
        } 后重新 launch`
      );
      return { recovered: false, url: await getPageUrl(page), error: String(recErr?.message || recErr) };
    }
  }

  const curUrl = await getPageUrl(page);
  if (isGoogleLoginUrl(curUrl)) {
    if (ctx && !ctx.ephemeral) await handleAuthHandoff({ ...ctx, log }).catch(() => {});
    return { recovered: false, needsLogin: true, url: curUrl };
  }

  const ov = await dismissOverlays(page);
  const sel = await clearSelection(page);
  const afterUrl = await getPageUrl(page);
  const needHomeReset =
    !isPhotosFeedUrl(afterUrl) || Boolean(ov?.remainingOverlay) || (sel && !sel.cleared);

  if (needHomeReset) {
    try {
      log("出错后复位浏览器页面至 Google 相册首页…");
      await gotoWithRecovery(page, PHOTOS_HOME_URL, { log });
      const resetUrl = await getPageUrl(page);
      if (isGoogleLoginUrl(resetUrl)) {
        if (ctx && !ctx.ephemeral) await handleAuthHandoff({ ...ctx, log }).catch(() => {});
        return { recovered: false, needsLogin: true, url: resetUrl };
      }
      return { recovered: true, resetToHome: true, url: resetUrl };
    } catch (recErr) {
      log(`复位首页失败: ${recErr?.message || recErr}`);
      return { recovered: false, url: await getPageUrl(page), error: String(recErr?.message || recErr) };
    }
  }

  return { recovered: true, resetToHome: false, url: afterUrl };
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
    const ov = await dismissOverlays(page);
    if (!ov.remainingOverlay) {
      if (!requireFeed) {
        if (await hasWizTokens(page)) {
          return { reused: true, url: currentUrl };
        }
      } else if (isPhotosFeedUrl(currentUrl)) {
        const sel = await clearSelection(page);
        if (sel.cleared) {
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
        } else {
          log(`残留选中态无法清空 (remaining=${sel.remaining})，重载首页`);
        }
      }
    } else {
      log("检测到无法关闭的残留弹窗，重载首页");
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
