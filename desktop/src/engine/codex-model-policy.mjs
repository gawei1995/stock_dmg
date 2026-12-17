import { isDeepStrictEqual } from "node:util";

export const CODEX_MODEL_POLICY = Object.freeze({ selection: "latest_xhigh", effort: "xhigh" });
const MAX_PAGES = 100;
const PAGE_LIMIT = 100;
const familyRank = ["luna", "terra", "sol", "", "astra"];
// Rank stable, general-purpose model names numerically, never by picker order,
// free-form descriptions, or a globally configured (possibly older) default.
// Do not opt in to a preview, specialty, paid Pro, mini or dated snapshot.
const generalGpt = /^gpt-([1-9]\d{0,3})(?:\.(\d{1,4}))?(?:\.(\d{1,4}))?(?:-(astra|sol|terra|luna))?$/;

function catalogError(kind, message) {
  return Object.assign(new Error(message), { kind, rpcMethod: "model/list" });
}

function invalidCatalog() {
  return catalogError("model_catalog", "模型目录不完整或前后不一致，无法确认最新可用的 xhigh 模型。本轮未发送，请稍后重试。");
}

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function candidate(entry) {
  if (!nonempty(entry?.id) || !nonempty(entry?.model)
    || (entry.hidden !== undefined && typeof entry.hidden !== "boolean")) throw invalidCatalog();
  if (entry.hidden || entry.modelSpecialty) return null;
  const version = generalGpt.exec(entry.model);
  if (!version) return null;
  if (entry.inputModalities !== undefined) {
    if (!Array.isArray(entry.inputModalities) || !entry.inputModalities.every(nonempty)) throw invalidCatalog();
    if (!entry.inputModalities.includes("text")) return null;
  }
  if (!Array.isArray(entry.supportedReasoningEfforts)
    || !entry.supportedReasoningEfforts.every(option => nonempty(option?.reasoningEffort))) throw invalidCatalog();
  return {
    model: entry.model,
    rank: [Number(version[1]), Number(version[2] ?? 0), Number(version[3] ?? 0),
      familyRank.indexOf(version[4] ?? ""), Number(entry.isDefault === true)],
    supportsXhigh: entry.supportedReasoningEfforts.some(option => option.reasoningEffort === CODEX_MODEL_POLICY.effort),
  };
}

function newestFirst(left, right) {
  for (const [index, value] of left.rank.entries()) {
    if (value !== right.rank[index]) return right.rank[index] - value;
  }
  return left.model.localeCompare(right.model);
}

// model/list is local to the active App Server and its configured provider.
// Resolve on each new turn, including resumed conversations. Never cache an
// entitlement across providers, account changes or runtime generations.
export async function resolveCodexTurnModel(rpc, {
  modelProvider = null, timeoutMs = 10_000, signal = null,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647
    || (modelProvider !== null && !nonempty(modelProvider))) throw invalidCatalog();
  const deadline = Date.now() + timeoutMs;
  const seenCursors = new Set();
  const byId = new Map();
  const byName = new Map();
  const candidates = [];
  const timeout = () => catalogError("model_catalog_timeout", "读取模型目录超时，无法确认 xhigh 支持。本轮未发送，请稍后重试。");
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeout();
    let response;
    let timer;
    try {
      response = await Promise.race([
        rpc.request("model/list", {
          cursor, limit: PAGE_LIMIT, includeHidden: false,
          ...(modelProvider === null ? {} : { modelProvider }),
        }, { timeoutMs: remaining }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(timeout()), remaining); }),
      ]);
    } catch (error) {
      if (Date.now() >= deadline || error?.kind === "timeout" || error?.kind === "model_catalog_timeout") throw timeout();
      // Provider errors may contain account-specific diagnostics.
      throw catalogError("model_catalog", "暂时无法读取模型目录。本轮未发送，请检查 Codex 登录状态和版本后重试。");
    } finally {
      clearTimeout(timer);
    }
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw timeout();
    if (!Array.isArray(response?.data)) throw invalidCatalog();
    for (const entry of response.data) {
      const option = candidate(entry);
      const previous = byId.get(entry.id) ?? byName.get(entry.model);
      if (previous) {
        if (!isDeepStrictEqual(previous, entry)) throw invalidCatalog();
        continue;
      }
      byId.set(entry.id, entry);
      byName.set(entry.model, entry);
      if (option) candidates.push(option);
    }
    if (Date.now() >= deadline) throw timeout();
    cursor = response.nextCursor ?? null;
    if (cursor === null) {
      candidates.sort(newestFirst);
      const selected = candidates.find(option => option.supportsXhigh);
      if (!selected) throw catalogError("model_unavailable",
        "当前没有支持 xhigh 的可用通用 GPT 模型。本轮未发送，请检查 Codex 的模型权限和版本。");
      return {
        model: selected.model,
        effort: CODEX_MODEL_POLICY.effort,
        newerWithoutXhigh: candidates[0] === selected ? null : candidates[0].model,
      };
    }
    if (!nonempty(cursor) || seenCursors.has(cursor)) throw invalidCatalog();
    seenCursors.add(cursor);
  }
  throw invalidCatalog();
}
