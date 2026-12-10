import { collectAlbumKeys, loadFeed, openAlbumByName } from "./lib/browser.mjs";
import { metaAll } from "./lib/rpc.mjs";
import { ensureSelected, selectAllByKeys, verifyGone } from "./lib/selection.mjs";
import { archiveSelected } from "./lib/album.mjs";

export async function runArchiveKeys({ page, config, log }) {
  const keys = config.keys;
  if (!keys.length) throw new Error("archive_keys requires non-empty keys");
  await loadFeed(page);

  const { byKey } = await metaAll(page, keys, { concurrency: config.concurrency, log });
  const inManagedAlbum = keys.filter(k =>
    (byKey.get(k)?.albums || []).some(a => config.managedAlbums.includes(a))
  );
  const notInAlbum = keys.filter(k => !inManagedAlbum.includes(k));

  // 默认护栏：只归档已在受管相册中的照片；--allow-no-album 时放开
  const inAlbumConfirmed = config.allowNoAlbum ? keys.slice() : inManagedAlbum;
  const skippedNotInAlbum = config.allowNoAlbum ? [] : notInAlbum;

  if (config.dryRun) {
    log("dry-run：只预览不归档");
    return {
      mode: "archive_keys",
      dryRun: true,
      allowNoAlbum: config.allowNoAlbum,
      requested: keys.length,
      inAlbumConfirmed,
      notInManagedAlbum: notInAlbum,
      skippedNotInAlbum,
      archived: null,
    };
  }

  let archived = null;
  if (inAlbumConfirmed.length > 0) {
    const selected = await selectAllByKeys(page, inAlbumConfirmed);
    log(`archive_keys 已选中 ${selected.length}/${inAlbumConfirmed.length}`);
    if (selected.length > 0) {
      await ensureSelected(page, inAlbumConfirmed, log);
      await archiveSelected(page, log);
      const tsList = selected.map(k => byKey.get(k)?.ts).filter(Boolean);
      const oldestTs = tsList.length ? Math.min(...tsList) : Date.now() - 30 * 86400000;
      archived = await verifyGone(page, selected, oldestTs, {
        maxScan: config.maxScan,
        defaultDays: config.days,
      });
    }
  }

  return {
    mode: "archive_keys",
    allowNoAlbum: config.allowNoAlbum,
    requested: keys.length,
    inAlbumConfirmed,
    notInManagedAlbum: notInAlbum,
    skippedNotInAlbum,
    archived,
  };
}

export async function runArchiveAlbum({ page, config, log }) {
  const albumName = config.archiveAlbum || config.album;
  if (!albumName) throw new Error("archive_album requires album name");

  await openAlbumByName(page, albumName, log);
  const limit = config.limit || 2000;
  const keys = await collectAlbumKeys(page, limit);
  log(`相册 ${albumName} 收集到 ${keys.length} 张`);
  if (!keys.length) throw new Error(`相册 ${albumName} 中没有照片`);

  const { byKey } = await metaAll(page, keys, { concurrency: config.concurrency, log });
  if (config.dryRun) {
    log("dry-run：只收集不归档");
    return {
      mode: "archive_album",
      dryRun: true,
      album: albumName,
      collected: keys.length,
      items: keys.map(k => ({
        key: k,
        name: byKey.get(k)?.name || null,
        when: byKey.get(k)?.ts ? new Date(byKey.get(k).ts).toISOString() : null,
        albums: byKey.get(k)?.albums || [],
      })),
    };
  }

  const selected = await selectAllByKeys(page, keys);
  log(`相册归档已选中 ${selected.length}/${keys.length}`);

  let archived = null;
  if (selected.length > 0) {
    await ensureSelected(page, keys, log);
    await archiveSelected(page, log);
    const tsList = selected.map(k => byKey.get(k)?.ts).filter(Boolean);
    const oldestTs = tsList.length ? Math.min(...tsList) : Date.now() - 365 * 86400000;
    archived = await verifyGone(page, selected, oldestTs, {
      maxScan: Math.max(config.maxScan, keys.length + 200),
      defaultDays: config.days,
    });
    log("相册归档校验: " + JSON.stringify(archived));
  }

  return {
    mode: "archive_album",
    album: albumName,
    collected: keys.length,
    selected: selected.length,
    archived,
    keys,
  };
}
