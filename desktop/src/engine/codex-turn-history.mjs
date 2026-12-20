import { isDeepStrictEqual } from "node:util";

const DEFAULT_BUDGET_MS = 5_000;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function assertHistoryItem(item) {
  // Keep unfamiliar native item variants intact, but require their common
  // envelope. A malformed message must not silently disappear from a history
  // read that is then labelled complete.
  if (!isRecord(item) || !isNonemptyString(item.id) || !isNonemptyString(item.type)
    || item.type === "agentMessage" && typeof item.text !== "string") {
    throw new Error("history_pagination_invalid");
  }
}

function historyPage(response) {
  if (!isRecord(response) || !Array.isArray(response.data)) {
    throw new Error("history_pagination_invalid");
  }
  return { entries: response.data, nextCursor: response.nextCursor ?? null };
}

function assertHistoryCursor(cursor) {
  if (cursor !== null && !isNonemptyString(cursor)) throw new Error("history_pagination_invalid");
}

/** Read a whole turn under one deadline, never labelling a paged prefix complete. */
export async function readCodexTurnItems(rpc, threadId, turnId, {
  budgetMs = DEFAULT_BUDGET_MS,
  maxPages = 20,
} = {}) {
  const deadlineAt = Date.now() + Math.max(1, Number(budgetMs) || DEFAULT_BUDGET_MS);
  const items = [];
  const seenItems = new Map();
  const seenCursors = new Set();
  let cursor = null;
  let reason = "history_unavailable";
  let hasUnverifiedPrefix = false;
  const request = async (method, params) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error("history_budget_exhausted");
    let timer;
    try {
      return await Promise.race([
        rpc.request(method, params, { timeoutMs: remaining }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("history_budget_exhausted")), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    for (let page = 0; page < maxPages; page += 1) {
      const response = await request("thread/items/list", {
        threadId, turnId, cursor, limit: 200, sortDirection: "asc",
      });
      const { entries, nextCursor } = historyPage(response);
      for (const entry of entries) {
        if (!isRecord(entry) || !isNonemptyString(entry.turnId) || entry.turnId !== String(turnId)) {
          throw new Error("history_pagination_invalid");
        }
        assertHistoryItem(entry.item);
        const id = entry.item.id;
        if (seenItems.has(id)) {
          if (!isDeepStrictEqual(seenItems.get(id), entry.item)) {
            throw new Error("history_pagination_invalid");
          }
          continue;
        }
        seenItems.set(id, entry.item);
        items.push(entry.item);
      }
      // Validate navigation after preserving the valid items from this page.
      assertHistoryCursor(nextCursor);
      cursor = nextCursor;
      if (!cursor) {
        if (items.length) return { items, complete: true, reason: null, hasUnverifiedPrefix: false };
        break;
      }
      hasUnverifiedPrefix = true;
      if (!entries.length || seenCursors.has(String(cursor))) {
        reason = "history_pagination_invalid";
        break;
      }
      seenCursors.add(String(cursor));
      reason = "history_page_limit";
    }
  } catch (error) {
    reason = Date.now() >= deadlineAt || error?.message === "history_budget_exhausted"
      ? "history_budget_exhausted"
      : error?.message === "history_pagination_invalid" ? error.message : "history_pagination_unavailable";
    hasUnverifiedPrefix ||= items.length > 0;
  }

  // Only spend the remainder of the same budget on the compatibility fallback.
  if (Date.now() < deadlineAt) {
    try {
      const response = await request("thread/turns/list", {
        threadId, limit: 12, sortDirection: "desc", itemsView: "full",
      });
      const { entries, nextCursor } = historyPage(response);
      assertHistoryCursor(nextCursor);
      const matchingTurns = entries.filter((entry) => isRecord(entry) && entry.id === String(turnId));
      if (matchingTurns.length > 1) throw new Error("history_pagination_invalid");
      const turn = matchingTurns[0];
      if (Array.isArray(turn?.items) && turn.items.length) {
        // Older native versions omit itemsView (its protocol default is full).
        // Explicit summary/notLoaded/unknown views cannot attest a whole turn,
        // even when the request asked the server for full items.
        if (turn.itemsView !== undefined && turn.itemsView !== "full") {
          throw new Error("history_full_turn_unavailable");
        }
        const ids = new Set();
        for (const item of turn.items) {
          assertHistoryItem(item);
          if (ids.has(item.id)) throw new Error("history_pagination_invalid");
          ids.add(item.id);
        }
        return { items: turn.items, complete: true, reason: null, hasUnverifiedPrefix: false };
      }
    } catch (error) {
      if (Date.now() >= deadlineAt || error?.message === "history_budget_exhausted") {
        reason = "history_budget_exhausted";
      } else if (["history_pagination_invalid", "history_full_turn_unavailable"].includes(error?.message)) {
        reason = error.message;
      }
    }
  }
  return { items, complete: false, reason, hasUnverifiedPrefix };
}
