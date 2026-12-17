import { isDeepStrictEqual } from "node:util";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PAGES = 100;
const PAGE_LIMIT = 100;

function catalogError(kind, code, message) {
  const error = new Error(message);
  error.name = "CodexAppCatalogError";
  error.kind = kind;
  error.code = code;
  error.rpcMethod = "app/list";
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function assertAppIdentity(app) {
  if (!isRecord(app) || !isNonemptyString(app.id) || !isNonemptyString(app.name)
    || ["isAccessible", "isEnabled"].some((field) => Object.hasOwn(app, field) && typeof app[field] !== "boolean")) {
    throw catalogError("protocol", "app_catalog_identity_invalid", "Codex App 清单返回了无效身份数据；未将部分目录标记为完整。");
  }
}

/** Read all app metadata pages under one deadline; never return a partial catalog. */
export async function listAllCodexApps(rpc, {
  threadId = null,
  forceRefetch = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw catalogError("configuration", "app_catalog_budget_invalid", "Codex App 清单时间预算必须是有限的正数。");
  }
  const deadlineAt = Date.now() + timeoutMs;
  const data = [];
  const seenApps = new Map();
  const seenCursors = new Set();
  let cursor = null;
  const timeoutError = () => catalogError("timeout", "app_catalog_timeout", "Codex App 清单读取超过整体时间预算；未将分页前缀标记为完整。");
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) throw timeoutError();
    let timer;
    let response;
    try {
      response = await Promise.race([
        Promise.resolve().then(() => rpc.request("app/list", {
          threadId,
          cursor,
          limit: PAGE_LIMIT,
          // A continuation must use the refreshed snapshot, not restart its
          // source loading and reorder pages beneath the current cursor.
          forceRefetch: page === 0 && forceRefetch === true,
        }, { timeoutMs: remainingMs })),
        new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), remainingMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (Date.now() >= deadlineAt) throw timeoutError();
    if (!isRecord(response) || !Array.isArray(response.data)) {
      throw catalogError("protocol", "app_catalog_response_invalid", "Codex App 清单返回了无效分页数据；未将部分目录标记为完整。");
    }
    const nextCursor = response.nextCursor ?? null;
    if (nextCursor !== null && !isNonemptyString(nextCursor)) {
      throw catalogError("protocol", "app_catalog_cursor_invalid", "Codex App 清单返回了无效分页游标；未确认目录完整。");
    }
    for (const app of response.data) {
      assertAppIdentity(app);
      if (seenApps.has(app.id)) {
        if (!isDeepStrictEqual(seenApps.get(app.id), app)) {
          throw catalogError("protocol", "app_catalog_identity_conflict", "Codex App 清单在分页期间返回了冲突身份；未合并不一致目录。");
        }
        continue;
      }
      seenApps.set(app.id, app);
      data.push(app);
    }
    if (Date.now() >= deadlineAt) throw timeoutError();
    if (nextCursor === null) return { data, nextCursor: null };
    if (seenCursors.has(nextCursor)) {
      throw catalogError("protocol", "app_catalog_cursor_cycle", "Codex App 清单返回了循环分页游标；未确认目录完整。");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw catalogError("protocol", "app_catalog_page_limit", `Codex App 清单超过 ${MAX_PAGES} 页；未将分页前缀标记为完整。`);
}
