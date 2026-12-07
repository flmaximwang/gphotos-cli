import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/gphotos_cli/js/runner.mjs";
import {
  dismissOverlays,
  ensurePhotosPage,
  ensureRpcReady,
  gotoWithRecovery,
  isUnresponsiveError,
} from "../src/gphotos_cli/js/lib/browser.mjs";
import { metaAll } from "../src/gphotos_cli/js/lib/rpc.mjs";
import {
  AuthHandoffError,
  closeSession,
  isSessionExpired,
  launchSession,
  loadSessionsStore,
  recordSession,
  statusSessions,
} from "../src/gphotos_cli/js/lib/session.mjs";

function withTempState(fn) {
  const dir = mkdtempSync(join(tmpdir(), "gphotos-session-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function createMockRuntime(initialSpaces = []) {
  let nextId = 100;
  const spaces = new Map();
  const calls = {
    taskSpace: [],
    takeOver: [],
    claim: [],
    finish: [],
    handOff: [],
  };

  function makePage({
    label = "p1",
    url = "about:blank",
    hasWiz = true,
    photos = 5,
    checkboxes = 5,
    failGotoOnce = false,
    metaResponses = null,
  } = {}) {
    let curUrl = url;
    let gotoCount = 0;
    let escapeCount = 0;
    let wizOk = hasWiz;
    let shouldFailGoto = failGotoOnce;
    let evalMetaIdx = 0;

    const page = {
      label,
      get gotoCount() {
        return gotoCount;
      },
      get escapeCount() {
        return escapeCount;
      },
      setUrl(u) {
        curUrl = u;
      },
      setWiz(v) {
        wizOk = v;
      },
      async url() {
        return curUrl;
      },
      async goto(target) {
        gotoCount++;
        if (shouldFailGoto) {
          shouldFailGoto = false;
          const err = new Error("EGO_PAGE_UNRESPONSIVE: navigation stuck");
          err.code = "EGO_PAGE_UNRESPONSIVE";
          throw err;
        }
        curUrl = target;
        if (/photos\.google\.com/i.test(target)) {
          wizOk = true;
        }
      },
      async waitForTimeout() {},
      keyboard: {
        async press(key) {
          if (key === "Escape") escapeCount++;
        },
      },
      async evaluate(fn, arg) {
        const src = String(fn);
        if (src.includes("fDcn4b") && Array.isArray(metaResponses)) {
          const resp = metaResponses[Math.min(evalMetaIdx++, metaResponses.length - 1)];
          return typeof resp === "function" ? resp(arg, wizOk) : resp;
        }
        if (src.includes("WIZ_global_data") && src.includes("checkbox")) {
          return {
            url: curUrl,
            hasWiz: wizOk,
            photos: /photos\.google\.com/i.test(curUrl) ? photos : 0,
            checkboxes: /photos\.google\.com/i.test(curUrl) ? checkboxes : 0,
          };
        }
        if (src.includes("WIZ_global_data")) {
          return wizOk;
        }
        if (src.includes("scrollTop")) {
          return { top: 0, height: 1000, client: 800 };
        }
        return null;
      },
    };
    return page;
  }

  function addSpace(entry) {
    const id = entry.id ?? nextId++;
    const page = entry.page || makePage(entry.pageOpts || {});
    const space = {
      id,
      name: entry.name || `Space ${id}`,
      ownership: entry.ownership || "agent",
      page,
      task: {
        spaceId: id,
        name: entry.name || `Space ${id}`,
        get ownership() {
          return space.ownership;
        },
        page(lbl) {
          return lbl === page.label ? page : page;
        },
        async pages() {
          return space.ownership === "user" ? [] : [page];
        },
        async tabs() {
          return [{ label: space.ownership === "user" ? undefined : page.label, page, active: true }];
        },
        async adopt(p) {
          return p;
        },
        async handOff() {
          space.ownership = "agentDelegatedToUser";
          calls.handOff.push(id);
        },
        async finish(opts) {
          calls.finish.push({ id, opts });
          spaces.delete(String(id));
        },
      },
    };
    spaces.set(String(id), space);
    return space;
  }

  for (const s of initialSpaces) addSpace(s);

  return {
    spaces,
    calls,
    makePage,
    addSpace,
    runtime: {
      async listTaskSpaces() {
        return [...spaces.values()].map(s => ({
          id: s.id,
          name: s.name,
          ownership: s.ownership,
        }));
      },
      async taskSpace(idOrName) {
        calls.taskSpace.push(idOrName);
        if (typeof idOrName === "number" || /^\d+$/.test(String(idOrName))) {
          const hit = spaces.get(String(idOrName));
          if (!hit) throw new Error(`Space ${idOrName} not found`);
          return hit.task;
        }
        const created = addSpace({ name: String(idOrName) });
        return created.task;
      },
      async takeOverTaskSpace(id) {
        calls.takeOver.push(id);
        const hit = spaces.get(String(id));
        if (!hit) throw new Error(`Space ${id} not found`);
        hit.ownership = "agent";
        return hit.task;
      },
      async claimTaskSpace(id) {
        calls.claim.push(id);
        const hit = spaces.get(String(id));
        if (!hit) throw new Error(`Space ${id} not found`);
        hit.ownership = "agent";
        return hit.task;
      },
    },
  };
}

test("session: launch creates warm TaskSpace, records sessions.json, and close finishes it", async () => {
  await withTempState(async stateDir => {
    const mock = createMockRuntime();
    const launched = await run(
      { mode: "launch", extra: { launch: { name: "Test Warm", ttlSec: 3600 } } },
      { ...mock.runtime, stateDir }
    );
    assert.equal(launched.mode, "launch");
    assert.equal(launched.status, "ready");
    assert.equal(launched.ttl_sec, 3600);
    assert.equal(launched.export_hint, `export GPHOTOS_SPACE_ID=${launched.space_id}`);
    assert.equal(mock.calls.finish.length, 0);

    const store = loadSessionsStore(stateDir);
    assert.ok(store.sessions[String(launched.space_id)]);

    const st = await statusSessions({ stateDir, listTaskSpaces: mock.runtime.listTaskSpaces });
    assert.equal(st.total, 1);
    assert.equal(st.sessions[0].space_id, launched.space_id);

    const closed = await run(
      { mode: "close", spaceId: launched.space_id },
      { ...mock.runtime, stateDir }
    );
    assert.deepEqual(closed.closed, [launched.space_id]);
    assert.deepEqual(closed.remaining, []);
    assert.equal(mock.calls.finish.length, 1);
    assert.deepEqual(mock.calls.finish[0].opts, { keep: [] });
  });
});

test("session: dual-mode runner finishes ephemeral runs and keeps explicit session alive", async () => {
  await withTempState(async stateDir => {
    const mock = createMockRuntime();
    const space = mock.addSpace({
      id: 42,
      pageOpts: {
        url: "https://photos.google.com/",
        hasWiz: true,
        metaResponses: [[{ key: "K1", name: "IMG_1.jpg", ts: 1700000000000, albums: [] }]],
      },
    });
    recordSession(stateDir, { space_id: 42, name: "Warm 42" });

    // Explicit session mode: reuses warm page (0 goto!) and does NOT call finish()
    const resSession = await run(
      {
        mode: "metadata",
        spaceId: 42,
        keys: ["K1"],
        extra: { metadata: { withDownloadInfo: false } },
      },
      { ...mock.runtime, stateDir }
    );
    assert.equal(resSession.succeeded, 1);
    assert.equal(space.page.gotoCount, 0);
    assert.equal(space.page.escapeCount, 1);
    assert.equal(mock.calls.finish.length, 0);

    // Ephemeral mode: creates new space and finishes it on exit
    const origTaskSpace = mock.runtime.taskSpace;
    mock.runtime.taskSpace = async idOrName => {
      const t = await origTaskSpace(idOrName);
      const sp = mock.spaces.get(String(t.spaceId));
      sp.page = mock.makePage({
        url: "about:blank",
        metaResponses: [[{ key: "K2", name: "IMG_2.jpg", ts: 1700000000000, albums: [] }]],
      });
      t.page = () => sp.page;
      t.pages = async () => [sp.page];
      return t;
    };

    const resEph = await run(
      {
        mode: "metadata",
        keys: ["K2"],
        extra: { metadata: { withDownloadInfo: false } },
      },
      { ...mock.runtime, stateDir }
    );
    assert.equal(resEph.succeeded, 1);
    assert.equal(mock.calls.finish.length, 1);
    // Space 42 is still alive
    assert.ok(mock.spaces.has("42"));
  });
});

test("session: stale & expired session cleanup via listTaskSpaces and close --all / --expired", async () => {
  await withTempState(async stateDir => {
    const mock = createMockRuntime([{ id: 10 }, { id: 11 }]);
    const oldIso = new Date(Date.now() - 10 * 3600 * 1000).toISOString();
    const freshIso = new Date().toISOString();

    recordSession(stateDir, { space_id: 10, last_used_at: oldIso, ttl_sec: 3600 });
    recordSession(stateDir, { space_id: 11, last_used_at: freshIso, ttl_sec: 3600 });
    recordSession(stateDir, { space_id: 999, last_used_at: freshIso, ttl_sec: 3600 }); // dead orphan

    assert.equal(isSessionExpired({ last_used_at: oldIso, ttl_sec: 3600 }), true);
    assert.equal(isSessionExpired({ last_used_at: freshIso, ttl_sec: 3600 }), false);

    // close --expired prunes 999 and closes 10, keeping 11
    const expRes = await closeSession({
      stateDir,
      closeExpired: true,
      ...mock.runtime,
    });
    assert.deepEqual(expRes.pruned, [999]);
    assert.deepEqual(expRes.closed, [10]);
    assert.deepEqual(expRes.remaining, [11]);

    // close --all closes remaining 11
    const allRes = await closeSession({
      stateDir,
      closeAll: true,
      ...mock.runtime,
    });
    assert.deepEqual(allRes.closed, [11]);
    assert.deepEqual(allRes.remaining, []);
  });
});

test("session: handOff on Google login redirect and takeOverTaskSpace on resume", async () => {
  await withTempState(async stateDir => {
    const mock = createMockRuntime();
    // Launch hits accounts.google.com -> hands off instead of closing space
    const origTaskSpace = mock.runtime.taskSpace;
    mock.runtime.taskSpace = async idOrName => {
      const t = await origTaskSpace(idOrName);
      if (typeof idOrName === "string") {
        const sp = mock.spaces.get(String(t.spaceId));
        sp.page.setUrl("https://accounts.google.com/v3/signin");
      }
      return t;
    };

    const launched = await launchSession({
      stateDir,
      name: "Auth Test",
      ...mock.runtime,
      warmFn: async (page, sessionCtx) => {
        page._gphotosSession = sessionCtx;
        await ensurePhotosPage(page, { requireFeed: true, sessionCtx });
      },
    });
    assert.equal(launched.status, "needs_login");
    assert.equal(launched.handed_off, true);
    assert.deepEqual(mock.calls.handOff, [launched.space_id]);
    assert.equal(mock.calls.finish.length, 0);

    // User finishes login; next command resumes with takeOverTaskSpace
    const sp = mock.spaces.get(String(launched.space_id));
    sp.page = mock.makePage({
      url: "https://photos.google.com/",
      hasWiz: true,
      metaResponses: [[{ key: "K1", name: "after_login.jpg", ts: 1700000000000, albums: [] }]],
    });
    sp.task.page = () => sp.page;
    sp.task.pages = async () => [sp.page];

    const resumed = await run(
      {
        mode: "metadata",
        spaceId: launched.space_id,
        keys: ["K1"],
        extra: { metadata: { withDownloadInfo: false } },
      },
      { ...mock.runtime, stateDir }
    );
    assert.equal(resumed.succeeded, 1);
    assert.deepEqual(mock.calls.takeOver, [launched.space_id]);
  });
});

test("browser/rpc: ensureRpcReady skips goto on warm page, reloads when off-origin, and metaAll refreshes token once", async () => {
  const mock = createMockRuntime();

  // Warm page -> 0 goto
  const warmPage = mock.makePage({ url: "https://photos.google.com/photo/ABC", hasWiz: true });
  const r1 = await ensureRpcReady(warmPage);
  assert.equal(r1.reused, true);
  assert.equal(warmPage.gotoCount, 0);
  assert.equal(warmPage.escapeCount, 1);

  // Off-origin page -> reloads photos.google.com
  const coldPage = mock.makePage({ url: "https://example.com/", hasWiz: false });
  const r2 = await ensureRpcReady(coldPage);
  assert.equal(r2.reused, false);
  assert.equal(coldPage.gotoCount, 1);

  // metaAll encounters stale token once -> reloads once -> succeeds
  const tokenPage = mock.makePage({
    url: "https://photos.google.com/",
    hasWiz: true,
    metaResponses: [
      [{ key: "K1", err: "http 401" }],
      [{ key: "K1", name: "recovered.jpg", ts: 1700000000000, albums: [] }],
    ],
  });
  const m = await metaAll(tokenPage, ["K1"], { retries: 2, log: () => {} });
  assert.equal(m.failed.length, 0);
  assert.equal(m.byKey.get("K1").name, "recovered.jpg");
  assert.equal(tokenPage.gotoCount, 1);
});

test("browser: gotoWithRecovery recovers from EGO_PAGE_UNRESPONSIVE cleanly", async () => {
  const mock = createMockRuntime();
  const stuckPage = mock.makePage({ url: "https://photos.google.com/", failGotoOnce: true });
  assert.equal(isUnresponsiveError({ code: "EGO_PAGE_UNRESPONSIVE" }), true);
  assert.equal(isUnresponsiveError(new Error("normal error")), false);

  await gotoWithRecovery(stuckPage, "https://photos.google.com/albums");
  assert.equal(stuckPage.gotoCount, 2);
  assert.equal(stuckPage.escapeCount, 1);
  assert.equal(await stuckPage.url(), "https://photos.google.com/albums");

  // dismissOverlays never throws on minimal page mocks
  await dismissOverlays({});
});
