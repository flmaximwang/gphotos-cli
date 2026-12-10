/**
 * lib/photo_ui.mjs — Shared Google Photos single-photo page UI helpers
 * (info panel, description box, favorite/archive/trash controls).
 */

import {
  detectPhotoPageState,
  gotoWithRecovery,
  handleLoginRedirect,
  waitFor,
} from "./browser.mjs";

export async function openPhotoAndInfo(page, key, log) {
  await gotoWithRecovery(
    page,
    `https://photos.google.com/photo/${encodeURIComponent(key)}`,
    { waitUntil: "domcontentloaded", timeout: 45000, log }
  );

  await waitFor(
    page,
    async () => {
      const st = await detectPhotoPageState(page, { requireInfoControl: true });
      if (st === "LOGIN") await handleLoginRedirect(page, log);
      if (st === "NOT_FOUND") throw new Error(`照片不存在或无权访问: ${key}`);
      return st === "READY";
    },
    { timeoutMs: 25000, intervalMs: 400, desc: `photo page ${key}` }
  );

  const infoVisible = async () =>
    await page.evaluate(() => {
      const W = window.innerWidth;
      const hit = [...document.querySelectorAll(
        'textarea[aria-label="Description"], textarea[aria-label="说明"], [aria-label^="Date taken"], [aria-label*="拍摄日期"]'
      )].find(e => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left > W * 0.5;
      });
      return !!hit;
    });

  await page.waitForTimeout(600);

  if (!(await infoVisible())) {
    const openBtnRect = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(e => {
        const r = e.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.height > 0 &&
          /^(Open info|Info|打开信息|信息)$/i.test((e.getAttribute("aria-label") || "").trim())
        );
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (openBtnRect) {
      await page.mouse.click(openBtnRect.x, openBtnRect.y);
    } else {
      await page.keyboard.press("i");
    }
    try {
      await waitFor(page, infoVisible, {
        timeoutMs: 5000,
        intervalMs: 300,
        desc: `info panel for ${key}`,
      });
    } catch {
      await page.keyboard.press("i");
      await waitFor(page, infoVisible, {
        timeoutMs: 10000,
        intervalMs: 300,
        desc: `info panel for ${key}`,
      });
    }
  }
  await page.waitForTimeout(400);
  log(`已打开照片信息面板: ${key}`);
}

export async function clearAndType(page, selectorOrRect, value, { useInsertText = false } = {}) {
  if (typeof selectorOrRect === "object" && selectorOrRect !== null) {
    await page.mouse.click(selectorOrRect.x, selectorOrRect.y);
  } else {
    await page.click(selectorOrRect);
  }
  await page.waitForTimeout(120);
  await page.evaluate(() => {
    const el = document.activeElement;
    if (el && typeof el.select === "function") el.select();
  });
  await page.keyboard.press("Meta+a").catch(() => {});
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(80);
  const remaining = await page.evaluate(() => {
    const el = document.activeElement;
    return el && "value" in el ? el.value : "";
  });
  if (remaining) {
    await page.evaluate(() => {
      const el = document.activeElement;
      if (el && typeof el.select === "function") el.select();
    });
    await page.keyboard.press("Control+a").catch(() => {});
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(80);
  }

  const text = String(value ?? "");
  if (!text) return;

  if (useInsertText && typeof page.keyboard?.insertText === "function") {
    await page.keyboard.insertText(text);
    await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Process" }));
    });
  } else if (useInsertText) {
    await page.evaluate(val => {
      const el = document.activeElement;
      if (!el) return;
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc?.set) desc.set.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, text);
  } else {
    await page.keyboard.type(text, { delay: 30 });
  }
  await page.waitForTimeout(120);
}

export async function readSidebarSnapshot(page) {
  return await page.evaluate(() => {
    const W = window.innerWidth;
    const inSidebar = e => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left > W * 0.5;
    };
    const dateEl = [...document.querySelectorAll('[aria-label^="Date taken"], [aria-label*="拍摄日期"]')].find(inSidebar);
    const timeEl = [...document.querySelectorAll('[aria-label^="Time taken"], [aria-label*="拍摄时间"]')].find(inSidebar);
    const tzEl = [...document.querySelectorAll('span[aria-label^="GMT"], span[aria-label^="UTC"]')].find(inSidebar);
    const locEl = [...document.querySelectorAll(
      '[aria-label="Edit location"], [aria-label="Add a location"], [aria-label="修改地点"], [aria-label="编辑地点"], [aria-label="添加地点"]'
    )].find(inSidebar);
    const descEl = [...document.querySelectorAll('textarea[aria-label="Description"], textarea[aria-label="说明"]')].find(inSidebar);

    const locLabel = locEl ? locEl.getAttribute("aria-label") || "" : "";
    const locText = locEl ? (locEl.innerText || "").replace(/\s+/g, " ").trim() : null;
    const isAddLoc = /add a location|添加地点/i.test(locLabel);

    return {
      dateText: dateEl ? (dateEl.innerText || "").trim() : null,
      timeText: timeEl ? (timeEl.innerText || "").trim() : null,
      tzText: tzEl ? (tzEl.innerText || "").trim() : null,
      locationText: isAddLoc ? null : locText,
      locationAriaLabel: locLabel || null,
      description: descEl ? descEl.value || "" : null,
    };
  });
}

export async function editDescriptionOnPage(page, descEdit, { dryRun, log }) {
  const taInfo = await page.evaluate(() => {
    const W = window.innerWidth;
    const ta = [...document.querySelectorAll('textarea[aria-label="Description"], textarea[aria-label="说明"]')].find(e => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left > W * 0.5;
    });
    if (!ta) return null;
    ta.scrollIntoView({ block: "center" });
    const r = ta.getBoundingClientRect();
    return {
      value: ta.value || "",
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    };
  });

  if (!taInfo) {
    return { ok: false, code: "DESCRIPTION_CONTROL_NOT_FOUND", error: "未在信息面板中找到照片说明输入框" };
  }

  const before = taInfo.value;
  let target;
  if (descEdit.clear) {
    target = "";
  } else if (descEdit.append) {
    target = before ? `${before}\n${descEdit.text}` : descEdit.text;
  } else {
    target = descEdit.text;
  }

  if (target === before) {
    return { ok: true, changed: false, before, after: before };
  }

  if (dryRun) {
    return { ok: true, dryRun: true, before, target };
  }

  log(`  description: ${JSON.stringify(before.slice(0, 40))} -> ${JSON.stringify(target.slice(0, 40))}`);
  await clearAndType(page, taInfo, target, { useInsertText: true });

  const detailsRect = await page.evaluate(() => {
    const W = window.innerWidth;
    const ta = [...document.querySelectorAll('textarea[aria-label="Description"], textarea[aria-label="说明"]')].find(
      e => e.getBoundingClientRect().left > W * 0.5
    );
    if (ta) {
      ta.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const hdr = [...document.querySelectorAll("div, h1, h2")].find(e => {
      const r = e.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.left > W * 0.5 &&
        /^(Details|详细信息|Info|信息)$/i.test((e.innerText || "").trim())
      );
    });
    if (!hdr) {
      if (ta) ta.blur();
      return null;
    }
    const r = hdr.getBoundingClientRect();
    return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 };
  });
  if (detailsRect) {
    await page.mouse.click(detailsRect.x, detailsRect.y);
  }
  await page.waitForTimeout(1400);

  const afterSnap = await readSidebarSnapshot(page);
  return {
    ok: true,
    changed: true,
    before,
    target,
    uiAfter: afterSnap.description,
  };
}

async function clickTopBarMoreOptions(page) {
  const rect = await page.evaluate(() => {
    const cands = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].filter(el => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
      const lbl = (el.getAttribute("aria-label") || "").trim();
      return /^(More options|更多选项)$/i.test(lbl);
    });
    if (!cands.length) return null;
    const r = cands[cands.length - 1].getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!rect) return false;
  await page.mouse.click(rect.x, rect.y);
  return true;
}

export async function inspectPhotoPageStatus(page) {
  const favorited = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 120;
    });
    return btns.some(b => /^(Unfavorite|Remove from favorites|取消收藏)$/i.test((b.getAttribute("aria-label") || "").trim()));
  });

  let archived = false;
  const opened = await clickTopBarMoreOptions(page);
  if (opened) {
    await page.waitForTimeout(550);
    archived = await page.evaluate(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      return items.some(el => {
        const s = ((el.getAttribute("aria-label") || "") + " " + (el.innerText || "")).trim();
        return /\bunarchive\b|取消归档/i.test(s);
      });
    });
    await clickTopBarMoreOptions(page).catch(() => {});
    await page.waitForTimeout(250);
  }
  return { favorited, archived };
}

export async function favoritePhotoOnPage(page, log) {
  const rect = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(el => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
      return /^(Favorite|Add to favorites|收藏)$/i.test((el.getAttribute("aria-label") || "").trim());
    });
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (rect) {
    await page.mouse.click(rect.x, rect.y);
    await page.waitForTimeout(600);
    log("  已恢复收藏状态");
    return true;
  }
  return false;
}

export async function archivePhotoOnPage(page, key, log) {
  await openPhotoAndInfo(page, key, log);
  const opened = await clickTopBarMoreOptions(page);
  if (!opened) return { ok: false, error: "未找到照片页 More options 按钮" };
  await page.waitForTimeout(550);
  const itemRect = await page.evaluate(() => {
    const items = [...document.querySelectorAll('[role="menuitem"]')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const hit = items.find(el => {
      const aria = (el.getAttribute("aria-label") || "").trim();
      const text = (el.innerText || "").trim();
      if (/unarchive|取消归档/i.test(aria) || /unarchive|取消归档/i.test(text)) return false;
      return /^(archive|归档)(\b|\s|-|$)/i.test(aria) || /^(archive|归档)(\b|\s|\n|-|$)/i.test(text);
    });
    if (!hit) return null;
    const r = hit.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!itemRect) {
    await clickTopBarMoreOptions(page).catch(() => {});
    return { ok: false, error: "菜单中未找到 Archive 选项" };
  }
  await page.mouse.click(itemRect.x, itemRect.y);
  await page.waitForTimeout(1500);
  log(`  已恢复归档状态: ${key}`);
  return { ok: true };
}

export async function trashPhotoOnPage(page, key, log) {
  await gotoWithRecovery(
    page,
    `https://photos.google.com/photo/${encodeURIComponent(key)}`,
    { waitUntil: "domcontentloaded", timeout: 45000, log }
  );
  await waitFor(
    page,
    async () => {
      const st = await page.evaluate(() => {
        if (/accounts\.google\.com/i.test(location.href)) return "LOGIN";
        const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(el => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
          return /move to trash|^delete$|移到回收站|移至回收站|删除/i.test(
            (el.getAttribute("aria-label") || "").trim()
          );
        });
        return btn ? "READY" : null;
      });
      if (st === "LOGIN") await handleLoginRedirect(page, log);
      return st === "READY";
    },
    { timeoutMs: 20000, intervalMs: 300, desc: `trash button on ${key}` }
  );
  await page.waitForTimeout(1800);

  let clickedBtn = null;
  const dialogs = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const btnInfo = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(el => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || r.top < 0 || r.top > 120) return false;
        return /move to trash|^delete$|移到回收站|移至回收站|删除/i.test(
          (el.getAttribute("aria-label") || "").trim()
        );
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { label: btn.getAttribute("aria-label"), x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (btnInfo) {
      await page.mouse.click(btnInfo.x, btnInfo.y);
      clickedBtn = btnInfo.label;
    } else {
      await page.keyboard.press("Shift+3");
      clickedBtn = "Shift+3";
    }
    await page.waitForTimeout(1400);

    for (let round = 0; round < 5; round++) {
      const st = await page.evaluate(() => {
        const dlg = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].find(d => {
          const r = d.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!dlg) return null;
        return (dlg.innerText || "").replace(/\s+/g, " ").slice(0, 140);
      });
      if (!st) break;
      dialogs.push(st);

      const targetBtn = await page.evaluate(() => {
        const dlg = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].find(d => {
          const r = d.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!dlg) return null;
        const btns = [...dlg.querySelectorAll('button, [role="button"]')].filter(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const wants = [
          /got it|continue|知道了|继续/i,
          /move .*trash|delete|移到回收站|移至回收站|删除/i,
        ];
        for (const re of wants) {
          const hit = btns.find(
            b =>
              re.test((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")) &&
              !/cancel|取消/i.test(b.innerText || "")
          );
          if (hit) {
            const r = hit.getBoundingClientRect();
            return {
              text: (hit.innerText || hit.getAttribute("aria-label") || "").trim(),
              x: r.left + r.width / 2,
              y: r.top + r.height / 2,
            };
          }
        }
        return null;
      });
      if (targetBtn) {
        await page.mouse.click(targetBtn.x, targetBtn.y);
      }
      const acted = targetBtn ? targetBtn.text : null;
      log(`  旧图移入回收站弹窗 ${round}: ${st.slice(0, 80)} -> ${acted}`);
      await page.waitForTimeout(1600);
    }

    await page.waitForTimeout(1200);
    const currentUrl = await page.evaluate(() => location.href).catch(() => "");
    if (!currentUrl.includes(key)) {
      log(`  旧图已移入回收站: ${key} (leftPhoto=true, attempt=${attempt + 1})`);
      return { ok: true, key, clickedBtn, dialogs, leftOldPhoto: true };
    }
    if (attempt === 0) {
      log(`  旧图移入回收站第 1 次未跳转，重试: ${key}`);
      await page.waitForTimeout(1000);
    }
  }

  log(`  旧图移入回收站未确认离开原页: ${key} (leftPhoto=false)`);
  return { ok: false, key, clickedBtn, dialogs, leftOldPhoto: false };
}
