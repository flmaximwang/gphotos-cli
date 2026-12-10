import { DEFAULT_STATE_DIR, loadConfig } from "./lib/config.mjs";
import {
  clearSelection,
  dismissOverlays,
  ensurePhotosPage,
  getPageUrl,
  isUnresponsiveError,
  recoverPageAfterError,
} from "./lib/browser.mjs";
import {
  AuthHandoffError,
  attachOrCreateTask,
  closeSession,
  launchSession,
  recordSession,
  statusSessions,
} from "./lib/session.mjs";

const DOM_HEAVY_MODES = new Set([
  "put_keys",
  "apply_keys",
  "put_document",
  "take_document",
  "archive_keys",
  "archive_album",
  "trash_keys",
  "edit",
  "describe",
  "upload",
  "unclassified",
]);

const MODE_REGISTRY = {
  scan: { module: "./scan.mjs", exportName: "runScan", needsBrowser: true },
  thumbs: { module: "./scan.mjs", exportName: "runThumbs", needsBrowser: true },
  metadata: { module: "./scan.mjs", exportName: "runMetadata", needsBrowser: true },
  put_keys: { module: "./put.mjs", exportName: "runPutKeys", needsBrowser: true },
  apply_keys: { module: "./put.mjs", exportName: "runPutKeys", needsBrowser: true },
  put_document: { module: "./put.mjs", exportName: "runPutDocument", needsBrowser: true },
  take_keys: { module: "./take.mjs", exportName: "runTakeKeys", needsBrowser: true },
  take_document: { module: "./take.mjs", exportName: "runTakeDocument", needsBrowser: true },
  archive_keys: { module: "./archive.mjs", exportName: "runArchiveKeys", needsBrowser: true },
  archive_album: { module: "./archive.mjs", exportName: "runArchiveAlbum", needsBrowser: true },
  trash_keys: { module: "./delete.mjs", exportName: "runTrashKeys", needsBrowser: true },
  delete_album: { module: "./delete.mjs", exportName: "runDeleteAlbum", needsBrowser: true },
  upload: { module: "./upload.mjs", exportName: "runUpload", needsBrowser: true },
  download: { module: "./download.mjs", exportName: "runDownload", needsBrowser: true },
  edit: { module: "./edit.mjs", exportName: "runEdit", needsBrowser: true },
  describe: { module: "./describe.mjs", exportName: "runDescribe", needsBrowser: true },
  unclassified: { module: "./unclassified.mjs", exportName: "runUnclassified", needsBrowser: true },
  trip_state: { module: "./scan.mjs", exportName: "runTripState", needsBrowser: false },
};

export async function run(
  runCfg = {},
  {
    taskSpace,
    listTaskSpaces,
    takeOverTaskSpace,
    claimTaskSpace,
    stateDir = DEFAULT_STATE_DIR,
  } = {}
) {
  const log = (...a) => console.log(...a);
  const { config, ignoredKeys, paths } = loadConfig(runCfg, stateDir);
  const spaceId = runCfg.spaceId ?? runCfg.space_id ?? null;

  // Session lifecycle modes
  if (config.mode === "launch") {
    const launchOpts = config.extra?.launch || {};
    const result = await launchSession({
      stateDir: paths.stateDir,
      name: launchOpts.name || null,
      ttlSec: launchOpts.ttlSec,
      taskSpace,
      listTaskSpaces,
      warmFn: async (page, sessionCtx) => {
        page._gphotosSession = sessionCtx;
        await ensurePhotosPage(page, {
          requireFeed: true,
          forceReload: true,
          sessionCtx,
          log,
        });
      },
      log,
    });
    log("RESULT_JSON " + JSON.stringify(result));
    return result;
  }

  if (config.mode === "close") {
    const closeOpts = config.extra?.close || {};
    const result = await closeSession({
      stateDir: paths.stateDir,
      spaceId: closeOpts.spaceId ?? spaceId,
      closeAll: Boolean(closeOpts.all),
      closeExpired: Boolean(closeOpts.expired),
      taskSpace,
      listTaskSpaces,
      takeOverTaskSpace,
      claimTaskSpace,
      log,
    });
    log("RESULT_JSON " + JSON.stringify(result));
    return result;
  }

  if (config.mode === "session_status") {
    const result = await statusSessions({
      stateDir: paths.stateDir,
      listTaskSpaces,
    });
    log("RESULT_JSON " + JSON.stringify(result));
    return result;
  }

  log(
    "CONFIG " +
      JSON.stringify({
        ...config,
        spaceId: spaceId ?? null,
        ignoredCount: ignoredKeys.size,
      })
  );

  const entry = MODE_REGISTRY[config.mode];
  if (!entry) {
    throw new Error(`unknown mode: ${config.mode}`);
  }

  const mod = await import(entry.module);
  const handler = mod[entry.exportName];
  if (typeof handler !== "function") {
    throw new Error(`handler ${entry.exportName} not found in ${entry.module}`);
  }

  if (!entry.needsBrowser) {
    const result = await handler({ config, ignoredKeys, paths, log });
    log("RESULT_JSON " + JSON.stringify(result));
    return result;
  }

  if (typeof taskSpace !== "function") {
    throw new Error("taskSpace is required for browser modes (run via ego-browser nodejs)");
  }

  const session = await attachOrCreateTask({
    spaceId,
    mode: config.mode,
    stateDir: paths.stateDir,
    taskSpace,
    listTaskSpaces,
    takeOverTaskSpace,
    claimTaskSpace,
    log,
  });

  const { task, page, ephemeral } = session;
  page._gphotosSession = {
    task,
    spaceId: session.spaceId,
    stateDir: paths.stateDir,
    ephemeral,
  };

  try {
    if (!ephemeral && DOM_HEAVY_MODES.has(config.mode)) {
      await dismissOverlays(page);
      await clearSelection(page);
    }
    const result = await handler({ page, task, session, config, ignoredKeys, paths, log });
    if (!ephemeral && session.spaceId != null) {
      const currentUrl = await getPageUrl(page);
      recordSession(paths.stateDir, {
        space_id: session.spaceId,
        url: currentUrl || null,
        ownership: task.ownership || "agent",
        page: page.label || "p1",
        last_used_at: new Date().toISOString(),
        healthy: true,
        last_error: null,
      });
    }
    log("RESULT_JSON " + JSON.stringify(result));
    return result;
  } catch (err) {
    if (!ephemeral && session.spaceId != null) {
      const isAuth = err instanceof AuthHandoffError || err?.name === "AuthHandoffError";
      if (isAuth) {
        const currentUrl = await getPageUrl(page);
        recordSession(paths.stateDir, {
          space_id: session.spaceId,
          url: currentUrl || null,
          ownership: task.ownership || "agentDelegatedToUser",
          page: page.label || "p1",
          last_used_at: new Date().toISOString(),
        });
      } else {
        const unresp = isUnresponsiveError(err);
        if (unresp) {
          log(
            `session ${session.spaceId}: recovering page from ${err.code || "EGO_PAGE_UNRESPONSIVE"}…`
          );
        }
        const rec = await recoverPageAfterError(page, {
          sessionCtx: page._gphotosSession,
          isUnresponsive: unresp,
          log,
        });
        const finalUrl = rec.url || (await getPageUrl(page));
        recordSession(paths.stateDir, {
          space_id: session.spaceId,
          url: finalUrl || null,
          ownership: rec.needsLogin ? "agentDelegatedToUser" : (task.ownership || "agent"),
          page: page.label || "p1",
          last_used_at: new Date().toISOString(),
          healthy: rec.recovered !== false,
          last_error: rec.recovered === false ? (rec.error || String(err?.message || err)) : null,
        });
      }
    }
    throw err;
  } finally {
    if (ephemeral) {
      await task.finish({ keep: [] }).catch(e => log("task.finish error: " + (e.message || e)));
    }
  }
}
