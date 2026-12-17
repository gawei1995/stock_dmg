import assert from "node:assert/strict";
import test from "node:test";
import { listAllMcpServerStatuses } from "../src/engine/codex-workspace.mjs";

test("catalog pagination shares one deadline and forwards only the remaining RPC budget", async () => {
  const calls = [];
  const rpc = { request: async (method, params, options) => {
    calls.push({ method, params, options });
    if (!params.cursor) {
      await new Promise(resolve => setTimeout(resolve, 15));
      return { data: [{ name: "first" }], nextCursor: "opaque cursor" };
    }
    return { data: [{ name: "second" }], nextCursor: null };
  } };
  const result = await listAllMcpServerStatuses(rpc, { threadId: "thread-catalog", timeoutMs: 1000 });
  assert.deepEqual(result.data.map(x => x.name), ["first", "second"]);
  assert.equal(calls[1].params.cursor, "opaque cursor");
  assert.ok(calls[1].options.timeoutMs < calls[0].options.timeoutMs);
});

test("an unresponsive later page expires the whole scan without publishing an empty or partial catalog", async () => {
  let calls = 0;
  let release;
  const rpc = { request: async () => ++calls === 1
    ? { data: [{ name: "broker-with-unknown-tools" }], nextCursor: "second" }
    : new Promise(resolve => { release = resolve; }) };
  await assert.rejects(listAllMcpServerStatuses(rpc, { timeoutMs: 20 }), { kind: "timeout" });
  assert.equal(calls, 2);
  release({ data: [], nextCursor: null });
});

test("malformed cursors and repeated pages are unavailable, never proof of complete isolation", async () => {
  for (const cursor of [3, {}, "", "   "]) {
    await assert.rejects(listAllMcpServerStatuses({ request: async () => ({ data: [], nextCursor: cursor }) }), { kind: "protocol" });
  }
  await assert.rejects(listAllMcpServerStatuses({ request: async () => ({ data: [], nextCursor: "same" }) }), /循环分页/);
});
