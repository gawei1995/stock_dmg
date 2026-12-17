import assert from "node:assert/strict";
import test from "node:test";
import { listAllCodexApps } from "../src/engine/codex-app-catalog.mjs";

const app = (id, extra = {}) => ({ id, name: `App ${id}`, isAccessible: true, isEnabled: true, ...extra });

test("all App pages preserve metadata and request one fresh snapshot for a particular thread", async () => {
  const calls = [];
  const first = app("one", { appMetadata: { seoDescription: "preserved" }, branding: { color: "blue" } });
  const second = app("two", { isAccessible: false, isEnabled: false, labels: ["extra"] });
  const result = await listAllCodexApps({ request: async (method, params, options) => {
    calls.push({ method, params, options });
    return params.cursor ? { data: [first, second], nextCursor: null } : { data: [first], nextCursor: "page-two" };
  } }, { threadId: "thread-a", forceRefetch: true });
  assert.deepEqual(result, { data: [first, second], nextCursor: null });
  assert.equal(result.data[0], first, "raw metadata is retained for the caller's normalization");
  assert.equal(result.data[1], second, "accessibility filtering remains the caller's responsibility");
  assert.deepEqual(calls.map(({ method, params }) => ({ method, ...params })), [
    { method: "app/list", threadId: "thread-a", cursor: null, limit: 100, forceRefetch: true },
    { method: "app/list", threadId: "thread-a", cursor: "page-two", limit: 100, forceRefetch: false },
  ]);
  assert.ok(calls[1].options.timeoutMs <= calls[0].options.timeoutMs);
});

test("empty complete directories and legacy fixtures without nextCursor remain supported", async () => {
  assert.deepEqual(await listAllCodexApps({ request: async () => ({ data: [], nextCursor: null }) }), { data: [], nextCursor: null });
  const legacy = { id: "legacy-app", name: "Legacy metadata" };
  assert.deepEqual(await listAllCodexApps({ request: async () => ({ data: [legacy] }) }), { data: [legacy], nextCursor: null });
});

test("malformed later App pages reject rather than exposing a successful prefix", async (t) => {
  const invalidResponses = [
    null, {}, { data: null }, { data: {} }, { data: "wrong" },
    ...[false, 0, 1, {}, [], "", " "].map((nextCursor) => ({ data: [], nextCursor })),
  ];
  for (const response of invalidResponses) {
    await t.test(JSON.stringify(response), async () => {
      await assert.rejects(listAllCodexApps({ request: async (_method, params) => params.cursor
        ? response : { data: [app("valid")], nextCursor: "page-two" },
      }), (error) => error.kind === "protocol" && error.rpcMethod === "app/list");
    });
  }
});

test("invalid App identities or state flags cannot silently disappear from a complete directory", async (t) => {
  for (const invalid of [null, [], {}, { id: 1, name: "numeric identity" }, { id: "missing-name" }, app(""), app("one", { name: " " }),
    app("one", { isAccessible: "true" }), app("one", { isEnabled: null })]) {
    await t.test(JSON.stringify(invalid), async () => {
      await assert.rejects(listAllCodexApps({ request: async () => ({ data: [app("valid"), invalid], nextCursor: null }) }),
        (error) => error.kind === "protocol" && error.code === "app_catalog_identity_invalid");
    });
  }
});

test("empty pages with advancing cursors continue through the complete directory", async () => {
  const cursors = [];
  const pages = [
    { data: [], nextCursor: "first-items" },
    { data: [app("one")], nextCursor: "empty-middle" },
    { data: [], nextCursor: "last-items" },
    { data: [app("two")], nextCursor: null },
  ];
  const result = await listAllCodexApps({ request: async (_method, params) => {
    cursors.push(params.cursor);
    return pages[cursors.length - 1];
  } });
  assert.deepEqual(cursors, [null, "first-items", "empty-middle", "last-items"]);
  assert.deepEqual(result, { data: [app("one"), app("two")], nextCursor: null });
});

test("repeated cursors and the page ceiling fail closed, including cycles through empty pages", async () => {
  await assert.rejects(listAllCodexApps({ request: async () => ({ data: [app("same")], nextCursor: "cycle" }) }),
    (error) => error.kind === "protocol" && error.code === "app_catalog_cursor_cycle");
  let emptyPageCalls = 0;
  await assert.rejects(listAllCodexApps({ request: async () => {
    emptyPageCalls += 1;
    return { data: [], nextCursor: "repeated-empty-page" };
  } }),
    (error) => error.kind === "protocol" && error.code === "app_catalog_cursor_cycle");
  assert.equal(emptyPageCalls, 2, "one empty page is valid; repeating its cursor is not");
  let calls = 0;
  await assert.rejects(listAllCodexApps({ request: async () => {
    calls += 1;
    return { data: [app(`app-${calls}`)], nextCursor: `cursor-${calls}` };
  } }), (error) => error.kind === "protocol" && error.code === "app_catalog_page_limit");
  assert.equal(calls, 100);
});

test("conflicting identities across pages are rejected even if they share an id", async () => {
  await assert.rejects(listAllCodexApps({ request: async (_method, params) => params.cursor
    ? { data: [app("same", { name: "Conflicting identity" })], nextCursor: null }
    : { data: [app("same")], nextCursor: "second" },
  }), (error) => error.kind === "protocol" && error.code === "app_catalog_identity_conflict");
});

test("one deadline bounds all pages even if RPC ignores its remaining timeout", async () => {
  const budgets = [];
  const startedAt = Date.now();
  await assert.rejects(listAllCodexApps({ request: async (_method, params, options) => {
    budgets.push(options.timeoutMs);
    if (params.cursor) return new Promise(() => {});
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { data: [app("one")], nextCursor: "slow-page" };
  } }, { timeoutMs: 60 }), (error) => error.kind === "timeout" && error.code === "app_catalog_timeout");
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] < budgets[0]);
  assert.ok(Date.now() - startedAt < 1000);
});

test("upstream errors retain their identity and classification without automatic retries", async () => {
  const original = Object.assign(new Error("synthetic 403 authorization required"), { kind: "rpc", rpcCode: 403 });
  let calls = 0;
  await assert.rejects(listAllCodexApps({ request: async () => { calls += 1; throw original; } }), (error) => error === original);
  assert.equal(calls, 1);
});
