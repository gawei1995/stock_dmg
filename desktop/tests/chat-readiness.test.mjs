import assert from "node:assert/strict";
import test from "node:test";
import { buildChatReadiness } from "../src/engine/chat-readiness.mjs";

test("a verified restricted conversation is as ready to chat as a verified full one", () => {
  assert.deepEqual(buildChatReadiness({ available: true, ready: true, readOnlyGuardReady: true,
    diagnostic: { state: "ready", code: "restricted_ready" } }),
  buildChatReadiness({ available: true, ready: true, readOnlyGuardReady: true,
    diagnostic: { state: "ready", code: "ready" } }));
});

test("only live preparation can queue; failed or missing verification cannot claim chat readiness", () => {
  const preparing = buildChatReadiness({ available: true, checking: true });
  assert.equal(preparing.state, "preparing");
  assert.equal(preparing.canQueue, true);
  for (const code of ["inventory_timeout", "session_configuration_missing", "config_unavailable", "verification_missing"]) {
    const result = buildChatReadiness({ available: true, ready: true,
      diagnostic: { state: "failed", code } });
    assert.equal(result.state, "blocked", code);
    assert.equal(result.canQueue, false, code);
    assert.equal(result.reasonCode, code);
  }
});

test("unavailable runtime cannot queue or inherit a stale ready flag", () => {
  assert.equal(buildChatReadiness({ available: false, ready: true, readOnlyGuardReady: true }).state, "unavailable");
  assert.equal(buildChatReadiness({ available: true,
    diagnostic: { state: "failed", code: "runtime_unavailable" } }).canQueue, false);
  assert.equal(buildChatReadiness({ available: true, ready: true, readOnlyGuardReady: true, checking: true }).state, "preparing");
  assert.equal(buildChatReadiness({ available: true, diagnostic: { state: "idle", code: "no_session" } }).canQueue, false,
    "an absent runtime handle is not a live preparation to wait for");
});
