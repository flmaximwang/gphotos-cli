import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/gphotos_cli/js/runner.mjs";
import {
  clearSelection,
  dismissOverlays,
  loadFeed,
  recoverPageAfterError,
} from "../src/gphotos_cli/js/lib/browser.mjs";
import { ensureSelected, selectAllByKeys } from "../src/gphotos_cli/js/lib/selection.mjs";
import { archiveSelected } from "../src/gphotos_cli/js/lib/album.mjs";
import { loadSessionsStore, recordSession } from "../src/gphotos_cli/js/lib/session.mjs";
import { runPutDocument, runPutKeys } from "../src/gphotos_cli/js/put.mjs";
import { runTakeDocument } from "../src/gphotos_cli/js/take.mjs";
import { runArchiveKeys } from "../src/gphotos_cli/js/archive.mjs";
import { runTrashKeys } from "../src/gphotos_cli/js/delete.mjs";
import { runThumbs } from "../src/gphotos_cli/js/scan.mjs";

function withTempState(fn) {
  const dir = mkdtempSync(join(tmpdir(), "gphotos-recovery-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function createStatefulDomPage({
  url = "https://photos.google.com/",
  tiles = ["K1", "K2", "K3"],
  albums = [{ key: "ALB_LAB", title: "📌 实验室", count: 0 }],
  metaByKey = {
    K1: { name: "IMG_1.jpg", ts: 1700000000000, albums: [] },
    K2: { name: "IMG_2.jpg", ts: 1700000100000, albums: [] },
    K3: { name: "IMG_3.jpg", ts: 1700000200000, albums: [] },
  },
  initialChecked = [],
  initialDialogs = [],
  failTrashAfterConfirm = false,
  permanentUnresponsive = false,
} = {}) {
  const state = {
    url,
    tiles: [...tiles],
    checked: new Set(initialChecked),
    dialogs: initialDialogs.map(d => ({ ...d })),
    menus: [],
    archived: new Set(),
    trashed: new Set(),
    albumMembership: new Map(
      Object.entries(metaByKey).map(([k, v]) => [k, new Set(v.albums || [])])
    ),
    clickedButtons: [],
    rpcCalls: [],
    gotoHistory: [],
    escapeCount: 0,
    shouldFailTrash: failTrashAfterConfirm,
  };

  function makeDocumentShim() {
    const makeRect = (top = 200, width = 100, height = 40) => ({
      top,
      left: 100,
      width,
      height,
    });

    const makeCheckboxEl = key => ({
      getAttribute(name) {
        if (name === "aria-checked") return state.checked.has(key) ? "true" : "false";
        return null;
      },
      click() {
        if (state.checked.has(key)) state.checked.delete(key);
        else state.checked.add(key);
      },
    });

    const makeTileEl = key => {
      const cb = makeCheckboxEl(key);
      const parent = {
        parentElement: null,
        querySelectorAll(sel) {
          return sel === '[role="checkbox"]' ? [cb] : [];
        },
      };
      return {
        parentElement: parent,
        getAttribute(name) {
          if (name === "href") return `/photo/${key}`;
          if (name === "aria-label") return `Photo - Portrait - May 1, 2024, 12:00:00 PM`;
          return null;
        },
      };
    };

    const makeDialogEl = dlg => ({
      innerText: dlg.text || "Dialog",
      getBoundingClientRect: () => makeRect(200, 400, 200),
      querySelectorAll(sel) {
        if (sel.includes("button")) {
          return (dlg.buttons || []).map(btn => ({
            innerText: btn.text || "",
            getAttribute(name) {
              if (name === "aria-label") return btn.aria || "";
              return null;
            },
            getBoundingClientRect: () => makeRect(260, 80, 32),
            click() {
              state.clickedButtons.push(`dialog:${btn.text || btn.aria}`);
              if (btn.closes !== false) {
                const idx = state.dialogs.indexOf(dlg);
                if (idx >= 0) state.dialogs.splice(idx, 1);
              }
              if (btn.onClick) btn.onClick(state);
            },
          }));
        }
        return [];
      },
    });

    const makeTopBarButtons = () => {
      const btns = [];
      if (state.checked.size > 0) {
        btns.push({
          innerText: "",
          getAttribute(name) {
            if (name === "aria-label") return "Clear selection";
            return null;
          },
          getBoundingClientRect: () => makeRect(20, 40, 40),
          click() {
            state.clickedButtons.push("topbar:Clear selection");
            state.checked.clear();
          },
        });
        btns.push({
          innerText: "",
          getAttribute(name) {
            if (name === "aria-label") return "More options";
            return null;
          },
          getBoundingClientRect: () => makeRect(20, 40, 40),
          click() {
            state.clickedButtons.push("topbar:More options");
            state.menus.push({
              items: [
                {
                  text: "Archive",
                  aria: "Archive",
                  onClick() {
                    for (const k of state.checked) {
                      state.archived.add(k);
                      const idx = state.tiles.indexOf(k);
                      if (idx >= 0) state.tiles.splice(idx, 1);
                    }
                    state.checked.clear();
                  },
                },
              ],
            });
          },
        });
        btns.push({
          innerText: "",
          getAttribute(name) {
            if (name === "aria-label") return "Move to trash";
            return null;
          },
          getBoundingClientRect: () => makeRect(20, 40, 40),
          click() {
            state.clickedButtons.push("topbar:Move to trash");
            state.dialogs.push({
              escResistant: true,
              text: "Move to trash?",
              buttons: [
                { text: "Cancel", aria: "Cancel" },
                {
                  text: "Move to trash",
                  aria: "Move to trash",
                  onClick() {
                    if (state.shouldFailTrash) {
                      throw new Error("simulated trash failure");
                    }
                    for (const k of state.checked) {
                      state.trashed.add(k);
                      const idx = state.tiles.indexOf(k);
                      if (idx >= 0) state.tiles.splice(idx, 1);
                    }
                    state.checked.clear();
                  },
                },
              ],
            });
          },
        });
      }
      return btns;
    };

    const makeMenuItems = () => {
      const out = [];
      for (const m of state.menus) {
        for (const it of m.items || []) {
          out.push({
            innerText: it.text || "",
            getAttribute(name) {
              if (name === "aria-label") return it.aria || "";
              return null;
            },
            getBoundingClientRect: () => makeRect(80, 120, 32),
            click() {
              state.clickedButtons.push(`menuitem:${it.text || it.aria}`);
              state.menus = [];
              if (it.onClick) it.onClick(state);
            },
          });
        }
      }
      return out;
    };

    return {
      title: "Google Photos",
      body: { innerText: "", click() {} },
      querySelector(sel) {
        const list = this.querySelectorAll(sel);
        return list[0] || null;
      },
      querySelectorAll(sel) {
        if (sel === 'a[href*="/photo/"]') {
          if (!/^https:\/\/photos\.google\.com\/?(\?.*)?$/i.test(state.url)) return [];
          return state.tiles.map(makeTileEl);
        }
        if (sel === '[role="checkbox"]') {
          if (!/^https:\/\/photos\.google\.com\/?(\?.*)?$/i.test(state.url)) return [];
          return state.tiles.map(makeCheckboxEl);
        }
        if (sel.includes('[role="dialog"]')) {
          return state.dialogs.map(makeDialogEl);
        }
        if (sel.includes('[role="menu"]')) {
          return state.menus.map(() => ({
            getBoundingClientRect: () => makeRect(60, 180, 120),
          }));
        }
        if (sel === '[role="menuitem"]') {
          return makeMenuItems();
        }
        if (sel.includes("button")) {
          return makeTopBarButtons();
        }
        if (sel === 'a[href*="/album/"]') {
          return [];
        }
        return [];
      },
    };
  }

  const page = {
    label: "p1",
    state,
    async url() {
      return state.url;
    },
    async goto(target) {
      state.gotoHistory.push(target);
      if (permanentUnresponsive) {
        const err = new Error("EGO_PAGE_UNRESPONSIVE: page frozen");
        err.code = "EGO_PAGE_UNRESPONSIVE";
        throw err;
      }
      state.url = target;
      state.dialogs = [];
      state.menus = [];
      state.checked.clear();
    },
    async waitForTimeout() {},
    keyboard: {
      async press(key) {
        if (key === "Escape") {
          state.escapeCount++;
          state.menus = [];
          state.dialogs = state.dialogs.filter(d => d.escResistant);
        }
      },
    },
    async evaluate(fn, arg) {
      if (permanentUnresponsive) {
        const err = new Error("EGO_PAGE_UNRESPONSIVE: eval timeout");
        err.code = "EGO_PAGE_UNRESPONSIVE";
        throw err;
      }
      const src = String(fn);
      if (src.includes("fDcn4b") && arg?.keys) {
        return arg.keys.map(k => {
          const base = metaByKey[k];
          if (!base) return { key: k, err: "not found" };
          return {
            key: k,
            dedupKey: `DD_${k}`,
            name: base.name,
            ts: base.ts,
            albums: [...(state.albumMembership.get(k) || [])],
          };
        });
      }
      if (src.includes("rpcid") && arg?.rpcid) {
        state.rpcCalls.push(arg);
        if (arg.rpcid === "Z5xsfc") {
          const rows = albums.map(a => [
            a.key,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            { 72930366: [null, a.title, null, a.count ?? 0] },
          ]);
          return { ok: true, data: [rows, null] };
        }
        if (arg.rpcid === "E1Cajb") {
          const itemKeys = Array.isArray(arg.payload?.[0]) ? arg.payload[0] : [];
          let albumKey = typeof arg.payload?.[1] === "string" ? arg.payload[1] : null;
          const title = arg.payload?.[2];
          let alb = albumKey ? albums.find(a => a.key === albumKey) : null;
          if (!alb) {
            albumKey = `ALB_NEW_${albums.length + 1}`;
            alb = { key: albumKey, title: title || albumKey, count: 0 };
            albums.push(alb);
          }
          for (const k of itemKeys) {
            if (!state.albumMembership.has(k)) state.albumMembership.set(k, new Set());
            state.albumMembership.get(k).add(alb.title);
          }
          alb.count = (alb.count || 0) + itemKeys.length;
          return { ok: true, data: [albumKey, itemKeys] };
        }
        if (arg.rpcid === "laUYf") {
          const albumKey = arg.payload?.[0];
          const alb = albums.find(a => a.key === albumKey);
          const itemKeys = arg.payload?.[1] || [];
          if (alb) {
            for (const k of itemKeys) {
              if (!state.albumMembership.has(k)) state.albumMembership.set(k, new Set());
              state.albumMembership.get(k).add(alb.title);
            }
          }
          return { ok: true, data: [] };
        }
        return { ok: true, data: [] };
      }

      const prevWindow = globalThis.window;
      const prevDoc = globalThis.document;
      const prevLoc = globalThis.location;
      globalThis.window = {
        WIZ_global_data: /^https:\/\/photos\.google\.com/i.test(state.url)
          ? { SNlM0e: "t", FdrFJe: "s", cfb2h: "b" }
          : {},
        location: { pathname: new URL(state.url).pathname },
        scrollBy() {},
      };
      globalThis.location = {
        href: state.url,
        pathname: new URL(state.url).pathname,
      };
      globalThis.document = makeDocumentShim();
      try {
        return fn(arg);
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDoc;
        globalThis.location = prevLoc;
      }
    },
  };

  return page;
}

test("recovery: dismissOverlays closes Esc-resistant dialog via Cancel without clicking Delete", async () => {
  const page = createStatefulDomPage({
    initialDialogs: [
      {
        escResistant: true,
        text: "Move to trash?",
        buttons: [
          { text: "Move to trash", aria: "Move to trash" },
          { text: "Cancel", aria: "Cancel" },
        ],
      },
    ],
  });

  const res = await dismissOverlays(page);
  assert.equal(res.hadOverlay, true);
  assert.equal(res.remainingOverlay, false);
  assert.equal(page.state.dialogs.length, 0);
  assert.deepEqual(page.state.clickedButtons, ["dialog:Cancel"]);

  // Unclosable dialog reports remainingOverlay=true so loadFeed forces reload
  const stuckPage = createStatefulDomPage({
    initialDialogs: [
      {
        escResistant: true,
        text: "Stuck dialog",
        buttons: [{ text: "Keep waiting", closes: false }],
      },
    ],
  });
  const stuckRes = await dismissOverlays(stuckPage, { maxRounds: 2 });
  assert.equal(stuckRes.remainingOverlay, true);

  await loadFeed(stuckPage);
  assert.ok(stuckPage.state.gotoHistory.includes("https://photos.google.com/"));
  assert.equal(stuckPage.state.dialogs.length, 0);
});

test("recovery: selection isolation clears stray checks before selectAllByKeys, in ensureSelected, and after archiveSelected timeout", async () => {
  const page = createStatefulDomPage({
    tiles: ["K1", "K2", "K3"],
    initialChecked: ["K1", "K2"],
  });

  // selectAllByKeys clears prior K1/K2 before selecting K3
  const selected = await selectAllByKeys(page, ["K3"]);
  assert.deepEqual(selected, ["K3"]);
  assert.deepEqual([...page.state.checked], ["K3"]);

  // ensureSelected detects stray K1/K2 when target is K3 and replaces selection
  page.state.checked = new Set(["K1", "K2"]);
  const ensured = await ensureSelected(page, ["K3"], () => {});
  assert.equal(ensured, 1);
  assert.deepEqual([...page.state.checked], ["K3"]);

  // clearSelection empties any remaining checked boxes
  const cleared = await clearSelection(page);
  assert.equal(cleared.cleared, true);
  assert.equal(page.state.checked.size, 0);

  // archiveSelected cleans up remaining selection if menu/shortcut fails to clear it
  const stubbornPage = createStatefulDomPage({
    tiles: ["K1"],
    initialChecked: ["K1"],
  });
  // Make Archive click no-op so countSelected stays 1 until forced cleanup
  const origEval = stubbornPage.evaluate.bind(stubbornPage);
  stubbornPage.evaluate = async (fn, arg) => {
    const src = String(fn);
    if (src.includes("menuitem")) return false;
    return origEval(fn, arg);
  };
  await archiveSelected(stubbornPage, () => {});
  assert.equal(stubbornPage.state.checked.size, 0);
});

test("recovery: runner cleans up failed command state so subsequent put_keys never archives stray keys", async () => {
  await withTempState(async stateDir => {
    const page = createStatefulDomPage({
      url: "https://photos.google.com/",
      tiles: ["K1", "K2", "K3"],
      initialChecked: ["K1", "K2"],
      initialDialogs: [
        {
          escResistant: true,
          text: "Move to trash?",
          buttons: [
            { text: "Move to trash", aria: "Move to trash" },
            { text: "Cancel", aria: "Cancel" },
          ],
        },
      ],
    });

    const task = {
      spaceId: 77,
      name: "Space 77",
      ownership: "agent",
      page: () => page,
      async pages() {
        return [page];
      },
    };
    const runtime = {
      stateDir,
      async listTaskSpaces() {
        return [{ id: 77, name: "Space 77", ownership: "agent" }];
      },
      async taskSpace() {
        return task;
      },
      async takeOverTaskSpace() {
        return task;
      },
      async claimTaskSpace() {
        return task;
      },
    };

    recordSession(stateDir, {
      space_id: 77,
      url: "https://photos.google.com/albums",
      ownership: "agent",
    });

    // 1. Failing command on /albums (non-existent album) resets page back to home and refreshes sessions.json url
    page.state.url = "https://photos.google.com/albums";
    await assert.rejects(
      () =>
        run(
          { mode: "archive_album", archiveAlbum: "NoSuchAlbum", spaceId: 77 },
          runtime
        ),
      /lists|albums list|timeout/i
    );
    assert.equal(page.state.url, "https://photos.google.com/");
    const storeAfterErr = loadSessionsStore(stateDir);
    assert.equal(storeAfterErr.sessions["77"].url, "https://photos.google.com/");

    // 2. Inject dirty state (Esc-resistant dialog + checked K1,K2) right before put_keys for K3
    page.state.checked = new Set(["K1", "K2"]);
    page.state.dialogs.push({
      escResistant: true,
      text: "Move to trash?",
      buttons: [
        { text: "Move to trash", aria: "Move to trash" },
        { text: "Cancel", aria: "Cancel" },
      ],
    });

    const putRes = await run(
      {
        mode: "put_keys",
        spaceId: 77,
        keys: ["K3"],
        targetAlbum: "📌 实验室",
      },
      runtime
    );
    assert.deepEqual(putRes.confirmedAdded, ["K3"]);
    assert.equal(page.state.archived.has("K3"), true);
    assert.equal(page.state.archived.has("K1"), false);
    assert.equal(page.state.archived.has("K2"), false);
    assert.equal(page.state.trashed.size, 0);
  });
});

test("recovery: unresponsive page where goto recovery also fails marks session unhealthy", async () => {
  await withTempState(async stateDir => {
    const deadPage = createStatefulDomPage({ permanentUnresponsive: true });
    const task = {
      spaceId: 88,
      name: "Space 88",
      ownership: "agent",
      page: () => deadPage,
      async pages() {
        return [deadPage];
      },
    };
    const runtime = {
      stateDir,
      async listTaskSpaces() {
        return [{ id: 88, name: "Space 88", ownership: "agent" }];
      },
      async taskSpace() {
        return task;
      },
    };
    recordSession(stateDir, { space_id: 88, url: "https://photos.google.com/" });

    await assert.rejects(
      () => run({ mode: "scan", spaceId: 88, days: 1, limit: 1 }, runtime),
      /EGO_PAGE_UNRESPONSIVE/
    );

    const store = loadSessionsStore(stateDir);
    assert.equal(store.sessions["88"].healthy, false);
    assert.ok(store.sessions["88"].last_error);

    // Direct recoverPageAfterError check
    const rec = await recoverPageAfterError(deadPage, {
      sessionCtx: { spaceId: 88 },
      isUnresponsive: true,
      log: () => {},
    });
    assert.equal(rec.recovered, false);
  });
});

test("dryRun: put_keys, archive_keys, and trash_keys respect dryRun without mutating", async () => {
  const page = createStatefulDomPage({
    tiles: ["K1", "K2"],
    albums: [{ key: "ALB_LAB", title: "📌 实验室", count: 1 }],
    metaByKey: {
      K1: { name: "IMG_1.jpg", ts: 1700000000000, albums: ["📌 实验室"] },
      K2: { name: "IMG_2.jpg", ts: 1700000100000, albums: [] },
    },
  });

  const putDry = await runPutKeys({
    page,
    config: {
      keys: ["K1", "K2"],
      targetAlbum: "📌 实验室",
      targetAlbums: ["📌 实验室"],
      concurrency: 2,
      days: 3,
      maxScan: 100,
      dryRun: true,
      anchor: null,
      extra: {},
    },
    log: () => {},
  });
  assert.equal(putDry.dryRun, true);
  assert.equal(putDry.selectedForAdd, 0);
  assert.equal(putDry.archived, null);
  assert.deepEqual(putDry.albumResults[0].wouldAdd, ["K2"]);
  assert.equal(page.state.archived.size, 0);
  assert.equal(
    page.state.rpcCalls.some(c => c.rpcid === "laUYf" || c.rpcid === "E1Cajb"),
    false
  );

  const arcDry = await runArchiveKeys({
    page,
    config: {
      keys: ["K1", "K2"],
      managedAlbums: ["📌 实验室"],
      allowNoAlbum: false,
      concurrency: 2,
      days: 3,
      maxScan: 100,
      dryRun: true,
    },
    log: () => {},
  });
  assert.equal(arcDry.dryRun, true);
  assert.deepEqual(arcDry.inAlbumConfirmed, ["K1"]);
  assert.deepEqual(arcDry.skippedNotInAlbum, ["K2"]);
  assert.equal(arcDry.archived, null);
  assert.equal(page.state.archived.size, 0);

  const trashDry = await runTrashKeys({
    page,
    config: {
      keys: ["K1", "K2"],
      concurrency: 2,
      days: 3,
      maxScan: 100,
      dryRun: true,
    },
    log: () => {},
  });
  assert.equal(trashDry.dryRun, true);
  assert.equal(trashDry.selected, 0);
  assert.equal(trashDry.trashed, null);
  assert.equal(page.state.trashed.size, 0);
});

test("notFound: runThumbs, runPutDocument, and runTakeDocument fail nonexistent photos immediately even when document.title is generic", async () => {
  await withTempState(async dir => {
    const makeNotFoundPage = () => ({
      async url() {
        return "https://photos.google.com/photo/NOPE";
      },
      async goto() {},
      async waitForTimeout() {},
      async screenshot() {
        throw new Error("screenshot must not be called on 404");
      },
      keyboard: { async press() {} },
      async evaluate(fn, arg) {
        const prevDoc = globalThis.document;
        const prevLoc = globalThis.location;
        globalThis.location = { href: "https://photos.google.com/photo/NOPE" };
        globalThis.document = {
          title: "Google Photos",
          body: { innerText: "404. Can't find photo." },
          querySelector: () => null,
          querySelectorAll: sel => {
            if (sel === "img") {
              return [
                {
                  complete: true,
                  src: "https://www.gstatic.com/images/error.png",
                  naturalWidth: 160,
                  dataset: {},
                  getBoundingClientRect: () => ({ width: 200, height: 200 }),
                },
              ];
            }
            return [];
          },
        };
        try {
          return fn(arg);
        } finally {
          globalThis.document = prevDoc;
          globalThis.location = prevLoc;
        }
      },
    });

    const p = makeNotFoundPage();
    const thumbsRes = await runThumbs({
      page: p,
      config: { keys: ["NOPE"], limit: 5, thumbDir: join(dir, "thumbs") },
      log: () => {},
    });
    assert.equal(thumbsRes.saved.length, 0);
    assert.equal(thumbsRes.failed.length, 1);
    assert.match(thumbsRes.failed[0].err, /照片不存在或无权访问/);

    const putDocRes = await runPutDocument({
      page: p,
      config: {
        keys: ["NOPE"],
        dryRun: true,
        extra: { document: { type: "Notes", dryRun: true } },
      },
      log: () => {},
    });
    assert.equal(putDocRes.succeeded.length, 0);
    assert.equal(putDocRes.failed.length, 1);
    assert.match(putDocRes.failed[0].error, /照片不存在或无权访问/);

    const takeDocRes = await runTakeDocument({
      page: p,
      config: {
        keys: ["NOPE"],
        dryRun: true,
        extra: { take: { kind: "document", dryRun: true } },
      },
      log: () => {},
    });
    assert.equal(takeDocRes.succeeded.length, 0);
    assert.equal(takeDocRes.failed.length, 1);
    assert.match(takeDocRes.failed[0].error, /照片不存在或无权访问/);
  });
});
