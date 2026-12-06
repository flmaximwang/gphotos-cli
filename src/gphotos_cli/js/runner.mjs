import { DEFAULT_STATE_DIR, loadConfig } from "./lib/config.mjs";

const MODE_REGISTRY = {
  scan: { module: "./scan.mjs", exportName: "runScan", needsBrowser: true },
  thumbs: { module: "./scan.mjs", exportName: "runThumbs", needsBrowser: true },
  metadata: { module: "./scan.mjs", exportName: "runMetadata", needsBrowser: true },
  put_keys: { module: "./put.mjs", exportName: "runPutKeys", needsBrowser: true },
  apply_keys: { module: "./put.mjs", exportName: "runPutKeys", needsBrowser: true },
  put_document: { module: "./put.mjs", exportName: "runPutDocument", needsBrowser: true },
  archive_keys: { module: "./archive.mjs", exportName: "runArchiveKeys", needsBrowser: true },
  archive_album: { module: "./archive.mjs", exportName: "runArchiveAlbum", needsBrowser: true },
  trash_keys: { module: "./delete.mjs", exportName: "runTrashKeys", needsBrowser: true },
  delete_album: { module: "./delete.mjs", exportName: "runDeleteAlbum", needsBrowser: true },
  upload: { module: "./upload.mjs", exportName: "runUpload", needsBrowser: true },
  download: { module: "./download.mjs", exportName: "runDownload", needsBrowser: true },
  edit: { module: "./edit.mjs", exportName: "runEdit", needsBrowser: true },
  unclassified: { module: "./unclassified.mjs", exportName: "runUnclassified", needsBrowser: true },
  trip_state: { module: "./scan.mjs", exportName: "runTripState", needsBrowser: false },
};

export async function run(runCfg = {}, { taskSpace, stateDir = DEFAULT_STATE_DIR } = {}) {
  const log = (...a) => console.log(...a);
  const { config, ignoredKeys, paths } = loadConfig(runCfg, stateDir);
  log("CONFIG " + JSON.stringify({ ...config, ignoredCount: ignoredKeys.size }));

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

  const runTag = `${process.pid}-${Date.now().toString(36).slice(-4)}-${Math.random().toString(36).slice(2, 6)}`;
  const task = await taskSpace(`Google 相册 (${config.mode}#${runTag})`);
  const page = task.page("p1");
  try {
    const result = await handler({ page, config, ignoredKeys, paths, log });
    log("RESULT_JSON " + JSON.stringify(result));
    return result;
  } finally {
    await task.finish({ keep: [] }).catch(e => log("task.finish error: " + (e.message || e)));
  }
}
