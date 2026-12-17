import assert from "node:assert/strict";
import test from "node:test";
import { resolveCodexTurnModel } from "../src/engine/codex-model-policy.mjs";

function model(name, options = {}) {
  return {
    id: "picker-" + name, model: name, hidden: false,
    supportedReasoningEfforts: ["medium", "xhigh", "max"].map(reasoningEffort => ({ reasoningEffort })),
    defaultReasoningEffort: "medium",
    ...options,
  };
}

test("complete provider-scoped pages sort GPT versions numerically, including two-digit minor versions", async () => {
  const first = model("gpt-6.9-astra", { isDefault: true });
  const pages = [
    { data: [first, model("gpt-5.5")], nextCursor: "a" },
    { data: [], nextCursor: "b" },
    { data: [first, model("gpt-6.10-sol"), model("gpt-6.10-astra")], nextCursor: null },
  ];
  const calls = [];
  const selected = await resolveCodexTurnModel({ request(method, params, { timeoutMs }) {
    calls.push({ method, params, timeoutMs });
    return pages.shift();
  } }, { modelProvider: "isolated" });
  assert.deepEqual(selected, { model: "gpt-6.10-astra", effort: "xhigh", newerWithoutXhigh: null });
  assert.deepEqual(calls.map(call => call.params.cursor), [null, "a", "b"]);
  assert.ok(calls.every(({ method, params, timeoutMs }) =>
    method === "model/list" && params.modelProvider === "isolated" && !params.includeHidden
    && !("threadId" in params) && timeoutMs > 0 && timeoutMs <= calls[0].timeoutMs));
});

test("only explicit text and xhigh support on a visible stable general model qualify", async () => {
  const ineligible = [
    ...["gpt-9-preview", "gpt-9-mini", "gpt-9-pro", "gpt-9-codex", "gpt-9-2026-01-01",
      "gpt-9-cyber", "gpt-daybreak-red-latest", "not-gpt-9"].map(name => model(name)),
    model("gpt-8", { hidden: true }), model("gpt-7", { modelSpecialty: "cyber" }),
    model("gpt-6.8", { inputModalities: ["image"] }),
    model("gpt-6.7-sol", {
      isDefault: true, defaultReasoningEffort: "xhigh",
      supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }],
    }),
  ];
  const request = (_method, params) => {
    assert.equal(Object.hasOwn(params, "modelProvider"), false);
    return { data: ineligible };
  };
  await assert.rejects(resolveCodexTurnModel({ request }), { kind: "model_unavailable" });
  ineligible.push(model("gpt-5.5", { inputModalities: ["text"] }));
  assert.deepEqual(await resolveCodexTurnModel({ request }), {
    model: "gpt-5.5", effort: "xhigh", newerWithoutXhigh: "gpt-6.7-sol",
  });
});

test("invalid, conflicting, cyclic or failed continuations never silently select the prefix", async () => {
  const first = model("gpt-6.3-astra");
  for (const next of [
    null, {}, { data: "bad" }, { data: [null] }, { data: [{ id: "bad" }] },
    { data: [model("gpt-6.4", { supportedReasoningEfforts: ["xhigh"] })] },
    { data: [model("gpt-6.4", { hidden: "no" })] },
    { data: [model("gpt-6.4", { inputModalities: "text" })] },
    { data: [model("gpt-6.4", { id: first.id })] },
    { data: [{ ...first, hidden: true }] },
    { data: [], nextCursor: " " }, { data: [], nextCursor: false }, { data: [], nextCursor: "next" },
    new Error("private-provider-details"),
  ]) {
    let calls = 0;
    await assert.rejects(resolveCodexTurnModel({ request() {
      if (++calls === 1) return { data: [first], nextCursor: "next" };
      if (next instanceof Error) throw next;
      return next;
    } }), error => error.kind === "model_catalog" && !error.message.includes("private-provider-details"));
    assert.equal(calls, 2);
  }
});

test("a hung final page is bounded and a provider ignoring its requested page size cannot loop forever", async () => {
  let count = 0;
  await assert.rejects(resolveCodexTurnModel({ request() {
    return { data: [model("gpt-6")], nextCursor: String(++count) };
  } }), { kind: "model_catalog" });
  assert.equal(count, 100);
  await assert.rejects(resolveCodexTurnModel({ request(_method, { cursor }) {
    if (!cursor) return { data: [model("gpt-6")], nextCursor: "late" };
    return new Promise(() => {});
  } }, { timeoutMs: 20 }), { kind: "model_catalog_timeout" });
});
