import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SESSIONS_FILENAME = "sessions.json";
export const DEFAULT_SESSION_TTL_SEC = 14400; // 4 hours

export class AuthHandoffError extends Error {
  constructor(message, { spaceId = null, handedOff = false } = {}) {
    super(message);
    this.name = "AuthHandoffError";
    this.spaceId = spaceId;
    this.handedOff = handedOff;
  }
}

export function sessionsPath(stateDir) {
  return join(stateDir, SESSIONS_FILENAME);
}

export function normalizeSpaceId(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  return s;
}

export function loadSessionsStore(stateDir) {
  const fp = sessionsPath(stateDir);
  if (!existsSync(fp)) {
    return { version: 1, sessions: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
      return { version: parsed.version || 1, sessions: { ...parsed.sessions } };
    }
  } catch {
    // Fall back to empty store on corrupted JSON
  }
  return { version: 1, sessions: {} };
}

export function saveSessionsStore(stateDir, store) {
  mkdirSync(stateDir, { recursive: true });
  const fp = sessionsPath(stateDir);
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, sessions: store.sessions || {} }, null, 2) + "\n", "utf8");
  renameSync(tmp, fp);
  return fp;
}

export function isSessionExpired(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== "object") return true;
  const ttlSec = Number(entry.ttl_sec ?? DEFAULT_SESSION_TTL_SEC);
  if (!Number.isFinite(ttlSec) || ttlSec <= 0) return false;
  const lastMs = Date.parse(entry.last_used_at || entry.created_at || "");
  if (!Number.isFinite(lastMs)) return false;
  return nowMs - lastMs > ttlSec * 1000;
}

export function reconcileSessions(store, liveSpaces = null, nowMs = Date.now()) {
  const nextSessions = { ...(store.sessions || {}) };
  const pruned = [];
  let changed = false;

  const liveById = Array.isArray(liveSpaces)
    ? new Map(liveSpaces.map(s => [String(s.id), s]))
    : null;

  const active = [];
  for (const [idKey, entry] of Object.entries(nextSessions)) {
    if (liveById) {
      const live = liveById.get(idKey);
      if (!live) {
        delete nextSessions[idKey];
        pruned.push(normalizeSpaceId(idKey));
        changed = true;
        continue;
      }
      if (live.ownership && entry.ownership !== live.ownership) {
        entry.ownership = live.ownership;
        changed = true;
      }
      if (live.name && !entry.name) {
        entry.name = live.name;
        changed = true;
      }
    }
    const expired = isSessionExpired(entry, nowMs);
    active.push({
      ...entry,
      space_id: normalizeSpaceId(entry.space_id ?? idKey),
      expired,
      live: liveById ? true : null,
    });
  }

  return {
    store: { version: 1, sessions: nextSessions },
    active,
    expired: active.filter(s => s.expired),
    pruned,
    changed,
  };
}

export function recordSession(stateDir, entry) {
  const store = loadSessionsStore(stateDir);
  const id = normalizeSpaceId(entry.space_id);
  const key = String(id);
  const nowIso = new Date().toISOString();
  const prev = store.sessions[key] || {};
  const next = {
    space_id: id,
    name: entry.name ?? prev.name ?? null,
    created_at: entry.created_at ?? prev.created_at ?? nowIso,
    last_used_at: entry.last_used_at ?? nowIso,
    ttl_sec: Number(entry.ttl_sec ?? prev.ttl_sec ?? DEFAULT_SESSION_TTL_SEC),
    url: entry.url ?? prev.url ?? null,
    ownership: entry.ownership ?? prev.ownership ?? "agent",
    page: entry.page ?? prev.page ?? "p1",
  };
  const healthy = entry.healthy !== undefined ? entry.healthy : prev.healthy;
  if (healthy === false) {
    next.healthy = false;
    next.last_error = entry.last_error ?? prev.last_error ?? null;
  }
  store.sessions[key] = next;
  saveSessionsStore(stateDir, store);
  return store.sessions[key];
}

export function removeSession(stateDir, spaceId) {
  const store = loadSessionsStore(stateDir);
  const key = String(normalizeSpaceId(spaceId));
  if (key in store.sessions) {
    delete store.sessions[key];
    saveSessionsStore(stateDir, store);
    return true;
  }
  return false;
}

export async function resolveManagedPage(task, { log = () => {} } = {}) {
  if (typeof task.pages === "function") {
    try {
      const managed = await task.pages();
      if (Array.isArray(managed) && managed.length > 0) {
        const p1 = managed.find(p => p && p.label === "p1");
        return p1 || managed[0];
      }
    } catch (e) {
      log(`resolveManagedPage: task.pages() failed: ${e.message || e}`);
    }
  }
  if (typeof task.tabs === "function" && typeof task.adopt === "function") {
    try {
      const tabs = await task.tabs();
      if (Array.isArray(tabs) && tabs.length > 0) {
        const pick = tabs.find(t => t && t.active) || tabs[0];
        if (pick) {
          if (pick.label && typeof task.page === "function") {
            return task.page(pick.label);
          }
          if (pick.page) {
            return await task.adopt(pick.page);
          }
        }
      }
    } catch (e) {
      log(`resolveManagedPage: task.tabs()/adopt() failed: ${e.message || e}`);
    }
  }
  return task.page("p1");
}

async function attachSpaceByOwnership(entry, { taskSpace, takeOverTaskSpace, claimTaskSpace }) {
  if (entry.ownership === "agentDelegatedToUser" && typeof takeOverTaskSpace === "function") {
    return await takeOverTaskSpace(entry.id);
  }
  if (entry.ownership === "user" && typeof claimTaskSpace === "function") {
    return await claimTaskSpace(entry.id);
  }
  return await taskSpace(entry.id);
}

export async function attachOrCreateTask({
  spaceId = null,
  mode = "run",
  stateDir,
  taskSpace,
  listTaskSpaces,
  takeOverTaskSpace,
  claimTaskSpace,
  log = console.log,
}) {
  const normalized = normalizeSpaceId(spaceId);
  if (normalized === null) {
    const runTag = `${process.pid}-${Date.now().toString(36).slice(-4)}-${Math.random().toString(36).slice(2, 6)}`;
    const task = await taskSpace(`Google 相册 (${mode}#${runTag})`);
    const page = task.page("p1");
    return {
      task,
      page,
      spaceId: task.spaceId ?? null,
      ephemeral: true,
    };
  }

  let task;
  if (typeof listTaskSpaces === "function") {
    const liveSpaces = await listTaskSpaces();
    const store = loadSessionsStore(stateDir);
    const rec = reconcileSessions(store, liveSpaces);
    if (rec.changed) saveSessionsStore(stateDir, rec.store);

    const entry = liveSpaces.find(s => String(s.id) === String(normalized));
    if (!entry) {
      removeSession(stateDir, normalized);
      throw new Error(
        `TaskSpace ${normalized} not found or already closed. Run 'gphotos launch' to start a new session.`
      );
    }
    task = await attachSpaceByOwnership(entry, {
      taskSpace,
      takeOverTaskSpace,
      claimTaskSpace,
    });
  } else {
    task = await taskSpace(normalized);
  }

  const page = await resolveManagedPage(task, { log });
  const actualId = task.spaceId ?? normalized;
  let currentUrl = null;
  try {
    if (typeof page.url === "function") currentUrl = await page.url();
  } catch {
    // Ignore transient url errors during attach
  }
  recordSession(stateDir, {
    space_id: actualId,
    name: task.name || null,
    url: currentUrl,
    ownership: task.ownership || "agent",
    page: page.label || "p1",
    last_used_at: new Date().toISOString(),
  });

  return {
    task,
    page,
    spaceId: actualId,
    ephemeral: false,
  };
}

export async function handleAuthHandoff({
  task,
  spaceId,
  stateDir,
  ephemeral = true,
  log = console.log,
}) {
  if (!ephemeral && task && typeof task.handOff === "function") {
    try {
      await task.handOff();
      if (stateDir && spaceId != null) {
        recordSession(stateDir, {
          space_id: spaceId,
          ownership: "agentDelegatedToUser",
          last_used_at: new Date().toISOString(),
        });
      }
      log(`SESSION_HANDOFF space_id=${spaceId} (user login/2FA required)`);
      return { handedOff: true, spaceId };
    } catch (e) {
      log(`task.handOff() failed: ${e.message || e}`);
    }
  }
  return { handedOff: false, spaceId };
}

export async function launchSession({
  stateDir,
  name = null,
  ttlSec = DEFAULT_SESSION_TTL_SEC,
  taskSpace,
  listTaskSpaces,
  warmFn,
  log = console.log,
}) {
  if (typeof taskSpace !== "function") {
    throw new Error("taskSpace is required for launch (run via ego-browser nodejs)");
  }

  let pruned = [];
  if (typeof listTaskSpaces === "function") {
    try {
      const liveSpaces = await listTaskSpaces();
      const rec = reconcileSessions(loadSessionsStore(stateDir), liveSpaces);
      if (rec.changed) saveSessionsStore(stateDir, rec.store);
      pruned = rec.pruned;
    } catch (e) {
      log(`launch: listTaskSpaces reconciliation skipped: ${e.message || e}`);
    }
  }

  const runTag = `${process.pid}-${Date.now().toString(36).slice(-4)}`;
  const spaceName = name || `Google 相册 Session (${runTag})`;
  const task = await taskSpace(spaceName);
  const page = await resolveManagedPage(task, { log });
  const spaceId = task.spaceId;
  const resolvedTtl = Number.isFinite(Number(ttlSec)) && Number(ttlSec) > 0
    ? Number(ttlSec)
    : DEFAULT_SESSION_TTL_SEC;

  let status = "ready";
  let handedOff = false;
  let url = "https://photos.google.com/";

  try {
    if (typeof warmFn === "function") {
      await warmFn(page, { task, spaceId, stateDir, ephemeral: false, log });
    }
    if (typeof page.url === "function") {
      url = (await page.url()) || url;
    }
  } catch (err) {
    if (err instanceof AuthHandoffError || err?.name === "AuthHandoffError") {
      status = "needs_login";
      handedOff = Boolean(err.handedOff);
      try {
        if (typeof page.url === "function") url = (await page.url()) || url;
      } catch {
        // ignore
      }
    } else {
      await task.finish({ keep: [] }).catch(e => log(`launch cleanup finish error: ${e.message || e}`));
      throw err;
    }
  }

  const meta = recordSession(stateDir, {
    space_id: spaceId,
    name: spaceName,
    ttl_sec: resolvedTtl,
    url,
    ownership: handedOff ? "agentDelegatedToUser" : (task.ownership || "agent"),
    page: page.label || "p1",
  });

  return {
    mode: "launch",
    space_id: spaceId,
    name: spaceName,
    page: meta.page,
    url: meta.url,
    status,
    handed_off: handedOff,
    created_at: meta.created_at,
    last_used_at: meta.last_used_at,
    ttl_sec: meta.ttl_sec,
    pruned,
    export_hint: `export GPHOTOS_SPACE_ID=${spaceId}`,
  };
}

export async function closeSession({
  stateDir,
  spaceId = null,
  closeAll = false,
  closeExpired = false,
  taskSpace,
  listTaskSpaces,
  takeOverTaskSpace,
  claimTaskSpace,
  log = console.log,
}) {
  if (typeof taskSpace !== "function") {
    throw new Error("taskSpace is required for close (run via ego-browser nodejs)");
  }

  const liveSpaces = typeof listTaskSpaces === "function" ? await listTaskSpaces() : null;
  const rec = reconcileSessions(loadSessionsStore(stateDir), liveSpaces);
  if (rec.changed) saveSessionsStore(stateDir, rec.store);

  const liveById = Array.isArray(liveSpaces)
    ? new Map(liveSpaces.map(s => [String(s.id), s]))
    : null;

  const targetSet = new Set();
  const normalized = normalizeSpaceId(spaceId);
  if (closeAll) {
    for (const s of rec.active) targetSet.add(String(s.space_id));
    if (normalized !== null) targetSet.add(String(normalized));
  } else if (closeExpired) {
    for (const s of rec.expired) targetSet.add(String(s.space_id));
  } else if (normalized !== null) {
    targetSet.add(String(normalized));
  } else {
    throw new Error("close requires --space <id>, GPHOTOS_SPACE_ID, --all, or --expired");
  }

  const closed = [];
  const alreadyClosed = [];
  const errors = [];

  for (const idStr of targetSet) {
    const id = normalizeSpaceId(idStr);
    if (liveById && !liveById.has(idStr)) {
      removeSession(stateDir, id);
      alreadyClosed.push(id);
      continue;
    }
    try {
      const entry = liveById ? liveById.get(idStr) : { id, ownership: "agent" };
      const task = await attachSpaceByOwnership(entry, {
        taskSpace,
        takeOverTaskSpace,
        claimTaskSpace,
      });
      await task.finish({ keep: [] });
      removeSession(stateDir, id);
      closed.push(id);
    } catch (e) {
      errors.push({ space_id: id, error: String(e.message || e) });
    }
  }

  const finalStore = loadSessionsStore(stateDir);
  return {
    mode: "close",
    closed,
    already_closed: alreadyClosed,
    pruned: rec.pruned,
    errors,
    remaining: Object.keys(finalStore.sessions).map(normalizeSpaceId),
  };
}

export async function statusSessions({
  stateDir,
  listTaskSpaces = null,
  nowMs = Date.now(),
}) {
  const liveSpaces = typeof listTaskSpaces === "function" ? await listTaskSpaces() : null;
  const rec = reconcileSessions(loadSessionsStore(stateDir), liveSpaces, nowMs);
  if (rec.changed) saveSessionsStore(stateDir, rec.store);

  return {
    mode: "session_status",
    sessions: rec.active,
    pruned: rec.pruned,
    total: rec.active.length,
    expired: rec.expired.length,
  };
}
