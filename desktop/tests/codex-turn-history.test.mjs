import assert from "node:assert/strict";
import test from "node:test";
import { readCodexTurnItems } from "../src/engine/codex-turn-history.mjs";

const entry = (id) => ({ turnId: "turn-a", item: { id, type: "agentMessage", phase: "final_answer", text: id } });

test("turn history preserves all pages in order and deduplicates boundary items", async () => {
  const calls = [];
  const result = await readCodexTurnItems({ request: async (method, params) => {
    calls.push(method);
    return params.cursor ? { data: [entry("one"), entry("two")], nextCursor: null }
      : { data: [entry("one")], nextCursor: "page-two" };
  } }, "thread-a", "turn-a");
  assert.deepEqual(result.items.map((item) => item.id), ["one", "two"]);
  assert.equal(result.complete, true);
  assert.equal(calls.length, 2);
});

test("one deadline bounds all pages even when a request never settles", async () => {
  const startedAt = Date.now();
  const budgets = [];
  const result = await readCodexTurnItems({ request: async (method, params, options) => {
    budgets.push(options.timeoutMs);
    if (params.cursor) return new Promise(() => {});
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { data: [entry("one")], nextCursor: "page-two" };
  } }, "thread-a", "turn-a", { budgetMs: 50 });
  assert.equal(result.complete, false);
  assert.equal(result.hasUnverifiedPrefix, true);
  assert.equal(result.reason, "history_budget_exhausted");
  assert.deepEqual(result.items.map((item) => item.id), ["one"]);
  assert.ok(budgets[1] < budgets[0]);
  assert.ok(Date.now() - startedAt < 1_000);
});

test("a valid full-turn fallback recovers an interrupted pagination without losing segments", async () => {
  const result = await readCodexTurnItems({ request: async (method, params) => {
    if (method === "thread/turns/list") return { data: [{ id: "turn-a", status: "completed", items: [entry("one").item, entry("two").item] }] };
    if (params.cursor) throw new Error("paging unavailable");
    return { data: [entry("one")], nextCursor: "page-two" };
  } }, "thread-a", "turn-a");
  assert.equal(result.complete, true);
  assert.equal(result.hasUnverifiedPrefix, false);
  assert.deepEqual(result.items.map((item) => item.id), ["one", "two"]);
});

test("cursor loops with no full-turn fallback are explicitly incomplete", async () => {
  const result = await readCodexTurnItems({ request: async (method) => {
    if (method === "thread/turns/list") return { data: [] };
    return { data: [entry("one")], nextCursor: "loop" };
  } }, "thread-a", "turn-a");
  assert.equal(result.complete, false);
  assert.equal(result.hasUnverifiedPrefix, true);
  assert.equal(result.reason, "history_pagination_invalid");
});

test("a malformed final page cannot certify a previously recovered prefix", async (t) => {
  for (const response of [null, {}, { data: null }, { data: "not-an-array", nextCursor: null }]) {
    await t.test(JSON.stringify(response), async () => {
      const result = await readCodexTurnItems({ request: async (method, params) => {
        if (method === "thread/turns/list") return { data: [] };
        return params.cursor ? response : { data: [entry("one")], nextCursor: "last-page" };
      } }, "thread-a", "turn-a");
      assert.deepEqual(result.items.map((item) => item.id), ["one"]);
      assert.equal(result.complete, false);
      assert.equal(result.hasUnverifiedPrefix, true);
      assert.equal(result.reason, "history_pagination_invalid");
    });
  }
});

test("malformed entries and wrong-turn items leave the valid prefix incomplete", async (t) => {
  const malformedEntries = [
    null,
    { item: entry("two").item },
    { ...entry("two"), turnId: "other-turn" },
    { turnId: "turn-a" },
    { turnId: "turn-a", item: [] },
    { turnId: "turn-a", item: { type: "agentMessage", text: "missing id" } },
    { turnId: "turn-a", item: { id: "two", type: "", text: "missing type" } },
    { turnId: "turn-a", item: { id: "two", type: "agentMessage", text: 42 } },
  ];
  for (const malformed of malformedEntries) {
    await t.test(JSON.stringify(malformed), async () => {
      const result = await readCodexTurnItems({ request: async (method) => {
        if (method === "thread/turns/list") return { data: [] };
        // Even entries recovered earlier in the same page remain available.
        return { data: [entry("one"), malformed], nextCursor: null };
      } }, "thread-a", "turn-a");
      assert.deepEqual(result.items.map((item) => item.id), ["one"]);
      assert.equal(result.complete, false);
      assert.equal(result.hasUnverifiedPrefix, true);
      assert.equal(result.reason, "history_pagination_invalid");
    });
  }
});

test("invalid cursor values cannot masquerade as an exhausted final page", async (t) => {
  for (const cursor of [false, 0, 7, {}, [], "", " "]) {
    await t.test(JSON.stringify(cursor), async () => {
      const result = await readCodexTurnItems({ request: async (method, params) => {
        if (method === "thread/turns/list") return { data: [] };
        return { data: [entry("one")], nextCursor: cursor };
      } }, "thread-a", "turn-a");
      assert.equal(result.complete, false);
      assert.equal(result.hasUnverifiedPrefix, true);
      assert.equal(result.reason, "history_pagination_invalid");
      assert.deepEqual(result.items.map((item) => item.id), ["one"]);
    });
  }
});

test("a structurally valid empty terminal page and unknown native item variant remain supported", async () => {
  const unknownItem = { id: "future-item", type: "futureNativeItem", extra: { preserved: true } };
  const result = await readCodexTurnItems({ request: async (_method, params) => params.cursor
    ? { data: [], nextCursor: null }
    : { data: [{ turnId: "turn-a", item: unknownItem }], nextCursor: "empty-terminal-page" },
  }, "thread-a", "turn-a");
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, [unknownItem]);
});

test("conflicting duplicate items cannot silently discard a changed boundary segment", async () => {
  const result = await readCodexTurnItems({ request: async (method, params) => {
    if (method === "thread/turns/list") return { data: [] };
    return params.cursor ? { data: [{ ...entry("one"), item: { ...entry("one").item, text: "changed text" } }], nextCursor: null }
      : { data: [entry("one")], nextCursor: "last-page" };
  } }, "thread-a", "turn-a");
  assert.equal(result.complete, false);
  assert.equal(result.hasUnverifiedPrefix, true);
  assert.equal(result.reason, "history_pagination_invalid");
  assert.equal(result.items[0].text, "one");
});

test("a malformed item page can still recover a validated full turn within the original budget", async () => {
  const budgets = [];
  const result = await readCodexTurnItems({ request: async (method, _params, options) => {
    budgets.push(options.timeoutMs);
    return method === "thread/items/list" ? { data: null, nextCursor: null }
      : { data: [{ id: "turn-a", status: "completed", itemsView: "full", items: [entry("one").item, entry("two").item] }] };
  } }, "thread-a", "turn-a", { budgetMs: 100 });
  assert.equal(result.complete, true);
  assert.equal(result.hasUnverifiedPrefix, false);
  assert.deepEqual(result.items.map((item) => item.id), ["one", "two"]);
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] <= budgets[0], "fallback must spend the remaining shared budget");
});

test("full-turn fallback rejects explicit summaries and malformed or duplicate items", async (t) => {
  const invalidTurns = [
    ...["summary", "notLoaded", "unknown", null].map((itemsView) => ({ id: "turn-a", itemsView, items: [entry("summary").item] })),
    { id: "turn-a", itemsView: "full", items: [entry("one").item, null] },
    { id: "turn-a", itemsView: "full", items: [entry("one").item, entry("one").item] },
    { id: "turn-a", itemsView: "full", items: [{ id: "bad-text", type: "agentMessage" }] },
  ];
  for (const turn of invalidTurns) {
    await t.test(JSON.stringify(turn), async () => {
      const result = await readCodexTurnItems({ request: async (method, params) => {
        if (method === "thread/turns/list") return { data: [turn] };
        if (params.cursor) throw new Error("paging unavailable");
        return { data: [entry("one")], nextCursor: "last-page" };
      } }, "thread-a", "turn-a");
      assert.equal(result.complete, false);
      assert.equal(result.hasUnverifiedPrefix, true);
      assert.deepEqual(result.items.map((item) => item.id), ["one"]);
    });
  }
});
