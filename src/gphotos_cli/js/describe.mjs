/**
 * describe.mjs — Edit Google Photos item description (UI-backed).
 *
 * Google Photos stores item descriptions server-side and does not populate them
 * from EXIF/XMP/IPTC tags on upload, so description updates stay UI-backed and
 * intentionally separated from file-backed `gphotos edit`.
 */

import { metaAll } from "./lib/rpc.mjs";
import { AuthHandoffError } from "./lib/session.mjs";
import { editDescriptionOnPage, openPhotoAndInfo } from "./lib/photo_ui.mjs";

export async function runDescribe({ page, config, log }) {
  const keys = config.keys || [];
  if (!keys.length) {
    throw new Error("describe requires at least one mediaKey");
  }

  const opts = config.extra?.describe || {};
  const clear = Boolean(opts.clear);
  const append = Boolean(opts.append);
  const text = opts.text != null ? String(opts.text) : null;

  if (!clear && text == null) {
    throw new Error("describe requires text (positional or --text) or --clear");
  }
  if (clear && (text != null || append)) {
    throw new Error("describe: cannot combine --clear with text or --append");
  }

  const descEdit = {
    clear,
    text: text ?? "",
    append,
  };

  const results = [];
  for (const key of keys) {
    const itemResult = { key, ok: true };
    try {
      await openPhotoAndInfo(page, key, log);

      const preRpc = await metaAll(page, [key], { concurrency: 1, retries: 2, log }).catch(() => ({
        byKey: new Map(),
      }));
      const preMeta = preRpc.byKey.get(key) || null;
      if (preMeta?.name) itemResult.name = preMeta.name;

      const res = await editDescriptionOnPage(page, descEdit, {
        dryRun: config.dryRun,
        log,
      });
      Object.assign(itemResult, res);

      if (!config.dryRun && res.ok && res.changed) {
        await page.waitForTimeout(800);
        const postRpc = await metaAll(page, [key], { concurrency: 1, retries: 2, log }).catch(() => ({
          byKey: new Map(),
        }));
        const postMeta = postRpc.byKey.get(key) || null;
        if (postMeta) {
          itemResult.verifiedMeta = {
            description: postMeta.description,
          };
          itemResult.verified = postMeta.description === res.target;
          if (!itemResult.verified) {
            itemResult.ok = false;
            itemResult.code = "DESCRIPTION_VERIFY_MISMATCH";
            itemResult.warning = `fDcn4b 校验不匹配: got ${JSON.stringify(postMeta.description)}`;
          }
        }
      }
    } catch (err) {
      if (err instanceof AuthHandoffError || err?.name === "AuthHandoffError") throw err;
      itemResult.ok = false;
      itemResult.error = String(err.message || err);
    }
    results.push(itemResult);
  }

  const succeeded = results.filter(r => r.ok).length;
  const failed = results.length - succeeded;

  return {
    mode: "describe",
    dryRun: Boolean(config.dryRun),
    requested: {
      description: clear ? "<CLEAR>" : text,
      append,
    },
    total: results.length,
    succeeded,
    failed,
    results,
  };
}
