import test from "node:test";
import assert from "node:assert/strict";

import { matchAlbumItemsForKeys, removeKeysFromAlbum } from "../src/gphotos_cli/js/lib/album.mjs";
import { runTakeKeys } from "../src/gphotos_cli/js/take.mjs";

function createRpcMockPage({
  albums = [],
  albumItemsByKey = {},
  metaByKey = {},
  removedTracker = [],
} = {}) {
  let gotoCount = 0;
  const curUrl = "https://photos.google.com/";
  const removedItemKeys = new Set();

  return {
    get gotoCount() {
      return gotoCount;
    },
    async url() {
      return curUrl;
    },
    async goto() {
      gotoCount++;
    },
    async waitForTimeout() {},
    keyboard: { async press() {} },
    async evaluate(fn, arg) {
      const src = String(fn);
      // hasWizTokens check
      if (src.includes("WIZ_global_data") && !src.includes("batchexecute")) {
        return true;
      }
      // meta (fDcn4b)
      if (src.includes("fDcn4b")) {
        return arg.keys.map(k => {
          const base = metaByKey[k];
          if (!base) return { key: k, err: "not found" };
          // Reflect removals by filtering album titles whose mapped itemKey was removed
          const currentAlbums = (base.albums || []).filter(title => {
            const alb = albums.find(a => a.title === title);
            if (!alb) return true;
            const items = albumItemsByKey[alb.key] || [];
            const hit = items.find(
              it => it.albumItemKey === k || (base.dedupKey && it.dedupKey === base.dedupKey)
            );
            return !hit || !removedItemKeys.has(hit.albumItemKey);
          });
          return {
            key: k,
            dedupKey: base.dedupKey || null,
            name: base.name || `${k}.jpg`,
            ts: base.ts || 1700000000000,
            albums: currentAlbums,
          };
        });
      }
      // callBatchRpc (Z5xsfc / snAcKc / ycV3Nd)
      if (src.includes("rpcid") && arg && arg.rpcid) {
        const { rpcid, payload } = arg;
        if (rpcid === "Z5xsfc") {
          const rows = albums.map(a => [a.key, null, null, null, null, null, null, null, null, null, null, null, { 72930366: [null, a.title, null, a.count ?? 1] }]);
          return { ok: true, data: [rows, null] };
        }
        if (rpcid === "snAcKc") {
          const albKey = payload[0];
          const alb = albums.find(a => a.key === albKey);
          const items = (albumItemsByKey[albKey] || [])
            .filter(it => !removedItemKeys.has(it.albumItemKey))
            .map(it => [it.albumItemKey, null, it.ts || 1700000000000, it.dedupKey, 28800000]);
          return { ok: true, data: [null, items, null, [albKey, alb?.title || ""]] };
        }
        if (rpcid === "ycV3Nd") {
          const keysToRemove = payload[0] || [];
          removedTracker.push({ rpcid, payload });
          for (const k of keysToRemove) removedItemKeys.add(k);
          return { ok: true, data: [] };
        }
        return { ok: false, err: `unexpected rpcid ${rpcid}` };
      }
      return null;
    },
  };
}

test("album: matchAlbumItemsForKeys resolves both direct albumItemKey and dedupKey", () => {
  const albumItems = [
    { albumItemKey: "AI_1", dedupKey: "DD_1" },
    { albumItemKey: "AI_2", dedupKey: "DD_2" },
    { albumItemKey: "AI_3", dedupKey: "DD_2" },
  ];
  const metaByKey = new Map([
    ["MK_2", { key: "MK_2", dedupKey: "DD_2" }],
    ["MK_MISSING", { key: "MK_MISSING", dedupKey: "DD_999" }],
  ]);

  const res = matchAlbumItemsForKeys(albumItems, ["AI_1", "MK_2", "MK_MISSING"], metaByKey);
  assert.deepEqual(res.albumItemKeys, ["AI_1", "AI_2", "AI_3"]);
  assert.deepEqual(res.notInAlbum, ["MK_MISSING"]);
  assert.equal(res.matched.length, 2);
  assert.equal(res.matched[0].matchedBy, "albumItemKey");
  assert.equal(res.matched[1].matchedBy, "dedupKey");
});

test("album: removeKeysFromAlbum respects dryRun and sends ycV3Nd payload when live", async () => {
  const removedCalls = [];
  const page = createRpcMockPage({
    albums: [{ key: "ALB_1", title: "Trip", count: 2 }],
    albumItemsByKey: {
      ALB_1: [{ albumItemKey: "AI_1", dedupKey: "DD_1" }],
    },
    metaByKey: {
      MK_1: { dedupKey: "DD_1", albums: ["Trip"] },
    },
    removedTracker: removedCalls,
  });

  const metaByKey = new Map([["MK_1", { dedupKey: "DD_1" }]]);

  const dry = await removeKeysFromAlbum(page, "Trip", ["MK_1", "MK_ABSENT"], {
    metaByKey,
    dryRun: true,
    log: () => {},
  });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.matchedKeys, ["MK_1"]);
  assert.deepEqual(dry.notInAlbum, ["MK_ABSENT"]);
  assert.deepEqual(dry.albumItemKeys, ["AI_1"]);
  assert.equal(dry.removedCount, 0);
  assert.equal(removedCalls.length, 0);

  const live = await removeKeysFromAlbum(page, "Trip", ["MK_1"], {
    metaByKey,
    dryRun: false,
    log: () => {},
  });
  assert.equal(live.removedCount, 1);
  assert.equal(removedCalls.length, 1);
  assert.deepEqual(removedCalls[0], { rpcid: "ycV3Nd", payload: [["AI_1"]] });

  await assert.rejects(
    () => removeKeysFromAlbum(page, "NoSuchAlbum", ["MK_1"], { metaByKey, log: () => {} }),
    /目标相册不存在/
  );
});

test("take: runTakeKeys reuses warm page, removes from multiple albums, and verifies via fDcn4b", async () => {
  const removedCalls = [];
  const page = createRpcMockPage({
    albums: [
      { key: "ALB_A", title: "Album A", count: 1 },
      { key: "ALB_B", title: "Album B", count: 1 },
    ],
    albumItemsByKey: {
      ALB_A: [{ albumItemKey: "AI_A1", dedupKey: "DD_1" }],
      ALB_B: [{ albumItemKey: "AI_B1", dedupKey: "DD_1" }],
    },
    metaByKey: {
      MK_1: { dedupKey: "DD_1", name: "IMG_1.JPG", ts: 1700000000000, albums: ["Album A", "Album B"] },
      MK_2: { dedupKey: "DD_2", name: "IMG_2.JPG", ts: 1700000000000, albums: [] },
    },
    removedTracker: removedCalls,
  });

  const res = await runTakeKeys({
    page,
    config: {
      keys: ["MK_1", "MK_2"],
      targetAlbums: ["Album A", "Album B"],
      concurrency: 2,
      dryRun: false,
      anchor: null,
      extra: { take: { albums: ["Album A", "Album B"], unarchive: false } },
    },
    log: () => {},
  });

  assert.equal(page.gotoCount, 0);
  assert.equal(res.mode, "take_keys");
  assert.equal(res.removedCount, 2);
  assert.deepEqual(res.confirmedRemoved, ["MK_1", "MK_2"]);
  assert.deepEqual(res.failedToRemove, []);
  assert.deepEqual(
    removedCalls.map(c => c.payload),
    [[["AI_A1"]], [["AI_B1"]]]
  );
});
