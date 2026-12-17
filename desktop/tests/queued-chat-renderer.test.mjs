import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../renderer/renderer.js", import.meta.url), "utf8");
function implementation(name) {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  const tail = source.slice(start), end = tail.slice(1).search(/\n(?:async )?function \w+\(/);
  return end < 0 ? tail : tail.slice(0, end + 1);
}
function fixture() {
  const calls = [], views = new Map();
  const ensureSessionView = id => {
    if (!views.has(id)) views.set(id, { draft: "", scope: "chat", transcript: [], researchContext: null, lastAgentResult: null });
    return views.get(id);
  };
  const state = { activeSessionId: "first", agentSessions: [{ id: "first", name: "新对话" }], analysisScope: "chat",
    chatReadiness: { state: "preparing", canQueue: true }, codexAvailable: false, queueIntentEpoch: 0, sessionsLoading: false,
    chatReplacementIntent: { epoch: 0, threadId: "first", preparationObserved: true }, consumedChatReplacements: new Set() };
  const elements = { agentInput: { value: "first question" }, agentAvailability: {}, agentSubmit: {}, agentCancel: {} };
  const context = vm.createContext({ state, elements, ensureSessionView, activeOperationForThread: () => null,
    saveActiveSessionView: () => { ensureSessionView(state.activeSessionId).draft = elements.agentInput.value; },
    startAgentOperation: request => { calls.push({ threadId: state.activeSessionId, request }); elements.agentInput.value = ""; return true; } });
  vm.runInContext(["chatCanQueue", "queueChatOperation", "cancelQueuedChat", "flushQueuedChat", "updateAgentSubmitState", "applyChatReplacement"].map(implementation).join("\n"), context);
  return { ...context, context, calls, views };
}

test("a preparatory message is sent once after its exact thread becomes ready; typing is preserved", () => {
  const f = fixture();
  f.updateAgentSubmitState();
  assert.equal(f.elements.agentSubmit.disabled, false);
  assert.equal(f.elements.agentSubmit.textContent, "发送并等待");
  assert.equal(f.queueChatOperation({ scope: "chat", task: "first question" }), true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.queueChatOperation({ scope: "chat", task: "duplicate" }), false);
  assert.equal(f.elements.agentSubmit.disabled, true);
  f.elements.agentInput.value = "new unsent typing";
  f.state.codexAvailable = true;
  f.state.chatReadiness = { state: "ready", canQueue: false };
  f.state.codexStatus = { threadId: "first" };
  f.updateAgentSubmitState(); f.updateAgentSubmitState();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].threadId, "first");
  assert.equal(f.calls[0].request.task, "first question");
  assert.equal(f.elements.agentInput.value, "new unsent typing");
  assert.equal(f.views.get("first").draft, "new unsent typing");
});

test("cancel and guard failure retain content and never dispatch an unverified turn", () => {
  const f = fixture();
  f.queueChatOperation({ scope: "chat", task: "original question" });
  f.elements.agentInput.value = "new typing";
  f.state.chatReadiness = { state: "blocked", canQueue: false };
  f.flushQueuedChat();
  assert.equal(f.calls.length, 0);
  f.cancelQueuedChat();
  assert.equal(f.elements.agentInput.value, "original question\n\nnew typing");
  assert.equal(f.state.queuedChat, null);
  f.updateAgentSubmitState();
  assert.equal(f.elements.agentSubmit.disabled, true);
});

test("late capabilities from another thread cannot dispatch the queue", () => {
  const f = fixture();
  f.queueChatOperation({ scope: "chat", task: "first-only" });
  f.state.codexAvailable = true;
  f.state.codexStatus = { threadId: "second" };
  f.flushQueuedChat();
  assert.equal(f.calls.length, 0);
  f.cancelQueuedChat();
  f.state.activeSessionId = "second";
  f.updateAgentSubmitState();
  assert.equal(f.calls.length, 0);
  assert.equal(f.views.get("first").draft, "first-only");
});

test("initial startup claims only the same verified current thread and provisioning waits for its final ID", () => {
  const f = fixture();
  f.state.activeSessionId = null;
  f.queueChatOperation({ scope: "chat", task: "startup" });
  f.state.codexAvailable = true;
  f.state.activeSessionId = "first";
  f.state.codexStatus = { threadId: "other" };
  f.flushQueuedChat(); assert.equal(f.calls.length, 0);
  f.state.codexStatus.threadId = "first";
  f.flushQueuedChat(); assert.equal(f.calls.length, 1);
  const g = fixture();
  g.state.activeSessionId = "provisioning-id";
  g.state.agentSessions = [{ id: "provisioning-id", provisioning: true }];
  g.queueChatOperation({ scope: "chat", task: "new-thread" });
  g.state.codexAvailable = true;
  g.state.codexStatus = { threadId: "actual-id" };
  g.flushQueuedChat(); assert.equal(g.calls.length, 0);
  g.state.agentSessions = [{ id: "actual-id" }];
  g.state.activeSessionId = "actual-id";
  g.state.queuedChat.threadId = "actual-id";
  g.flushQueuedChat(); assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0].threadId, "actual-id");
});

test("only a matching empty thread replacement moves draft and pending text; prior thread remains", () => {
  const f = fixture();
  f.queueChatOperation({ scope: "chat", task: "queued" });
  f.elements.agentInput.value = "unsent";
  const capabilities = { threadId: "replacement", chatReadiness: { replacement: { previousThreadId: "first", threadId: "replacement", reason: "tools_unavailable" } } };
  assert.equal(f.applyChatReplacement(capabilities), true);
  assert.equal(f.state.activeSessionId, "replacement");
  assert.equal(f.state.queuedChat.threadId, "replacement");
  assert.equal(f.views.get("replacement").draft, "unsent");
  assert.ok(f.state.agentSessions.some(item => item.id === "first"));
  const g = fixture();
  g.state.activeSessionId = "other";
  assert.equal(g.applyChatReplacement(capabilities), false);
  assert.equal(g.state.activeSessionId, "other");
  const h = fixture();
  h.ensureSessionView("first").transcript = [{ role: "user", text: "prior history" }];
  assert.equal(h.applyChatReplacement(capabilities), false);
  assert.equal(h.state.activeSessionId, "first");
});

test("a ready event after an initially empty list requests the local final pointer, not another preparation", () => {
  let lists = 0, updates = 0;
  const state = { activeSessionId: null, queuedChat: { threadId: null, epoch: 0 }, codexAvailable: false };
  const context = vm.createContext({ state, setCodexStatus: value => { updates++; state.codexAvailable = value.readOnlyGuardReady === true; },
    updatePromptSuggestions() {}, loadAgentSessions: () => { lists++; } });
  vm.runInContext(implementation("setAgentCapabilities"), context);
  context.setAgentCapabilities({ threadId: "final-startup-thread", ready: true, readOnlyGuardReady: true });
  assert.equal(lists, 1);
  assert.equal(state.queuedChat.threadId, null, "only the exact local session/open result may claim the queued message");
  state.activeSessionId = "chosen-by-user";
  context.setAgentCapabilities({ threadId: "late-old-thread", ready: true, readOnlyGuardReady: true });
  assert.equal(updates, 1, "late other-thread state must not alter current readiness");
});

test("failed creation cancels its waiting message and preserves both former and newly typed drafts", async () => {
  const f = fixture();
  let reject;
  f.state.sessionViews = f.views;
  f.state.sessionOpenEpoch = 0;
  f.state.activeSessionId = "first";
  f.elements.agentInput.value = "former draft";
  Object.assign(f.context, { api: { agentSessions: { create: () => new Promise((_resolve, failed) => { reject = failed; }) } },
    crypto: { randomUUID: () => "test-create" }, restoreSessionComposer(view) { f.elements.agentInput.value = view.draft; }, renderOpenedSession() {}, resetAgentConversation() {}, renderAgentSessions() {}, setSystemMessage() {}, restoreSessionAgentResult() {} });
  vm.runInContext(implementation("createAgentSession"), f.context);
  const creating = f.context.createAgentSession();
  f.elements.agentInput.value = "new question";
  f.context.queueChatOperation({ scope: "chat", task: "new question" });
  f.elements.agentInput.value = "new unsent typing";
  reject(new Error("synthetic creation failure"));
  assert.equal(await creating, null);
  assert.equal(f.state.queuedChat, null);
  assert.equal(f.state.activeSessionId, "first");
  assert.equal(f.calls.length, 0);
  assert.match(f.elements.agentInput.value, /former draft[\s\S]*new question[\s\S]*new unsent typing/);
});

test("a consumed replacement cannot switch back or retarget a new queue after an explicit return to the original thread", async () => {
  const f = fixture();
  const capability = { threadId: "replacement", chatReadiness: { replacement: { previousThreadId: "first", threadId: "replacement", reason: "tools_unavailable" } } };
  f.queueChatOperation({ scope: "chat", task: "first preparation" });
  assert.equal(f.applyChatReplacement(capability), true);
  f.state.sessionOpenEpoch = 0;
  Object.assign(f.elements, { historyPanel: {}, historyToggle: { setAttribute() {}, classList: { remove() {} } }, agentSessionSelect: {} });
  Object.assign(f.context, { api: { agentSessions: { open: async id => ({ activeSessionId: id, session: { id } }) } },
    syncActiveAgents() {}, renderOpenedSession() {}, renderAgentSessions() {}, setSystemMessage: message => assert.fail(message),
    setCodexStatus: () => assert.fail("a late replacement must not update the chosen thread's readiness"), updatePromptSuggestions() {} });
  vm.runInContext(["openAgentSession", "setAgentCapabilities"].map(implementation).join("\n"), f.context);
  await f.context.openAgentSession("first");
  assert.equal(f.state.activeSessionId, "first");
  assert.equal(f.state.chatReplacementIntent, null, "an explicit switch revokes the old migration intent");
  f.elements.agentInput.value = "new question for original thread";
  f.queueChatOperation({ scope: "chat", task: "new question for original thread" });
  const queue = f.state.queuedChat;
  f.context.setAgentCapabilities(capability); f.context.setAgentCapabilities(capability);
  assert.equal(f.state.activeSessionId, "first");
  assert.equal(f.state.queuedChat, queue);
  assert.equal(queue.threadId, "first");
  assert.equal(queue.request.task, "new question for original thread");
  assert.equal(f.calls.length, 0);
});

test("a migration is one-use even if a delayed preparatory state tries to rearm the same pair", () => {
  const f = fixture();
  const capability = { threadId: "replacement", chatReadiness: { replacement: { previousThreadId: "first", threadId: "replacement" } } };
  assert.equal(f.applyChatReplacement(capability), true);
  f.state.activeSessionId = "first";
  f.state.chatReplacementIntent = { epoch: 0, threadId: "first", preparationObserved: true };
  assert.equal(f.applyChatReplacement(capability), false);
  assert.equal(f.state.activeSessionId, "first");
});

test("a replacement target with transcript or a saved result cannot receive another thread's draft or queue", () => {
  for (const occupied of [{ transcript: [{ role: "assistant", text: "existing answer" }] }, { lastAgentResult: { run: { id: "saved-result" } } }]) {
    const f = fixture();
    const target = f.ensureSessionView("replacement");
    Object.assign(target, occupied);
    f.queueChatOperation({ scope: "chat", task: "must stay with first" });
    const queue = f.state.queuedChat;
    const capability = { threadId: "replacement", chatReadiness: { replacement: { previousThreadId: "first", threadId: "replacement" } } };
    assert.equal(f.applyChatReplacement(capability), false);
    assert.equal(f.state.activeSessionId, "first");
    assert.equal(f.state.queuedChat, queue);
    assert.equal(queue.threadId, "first");
    assert.equal(target.draft, "");
    assert.equal(f.state.chatReplacementIntent.consumed, undefined);
  }
});

test("a replaced startup releases its list ownership immediately and a late old list cannot open or restore its thread", async () => {
  const f = fixture();
  f.state.sessionOpenEpoch = 0;
  f.queueChatOperation({ scope: "chat", task: "live startup question" });
  let releaseOld, releaseNew, lists = 0;
  const opened = [], snapshots = [];
  Object.assign(f.context, {
    api: { agentSessions: {
      list: () => new Promise(resolve => { if (++lists === 1) releaseOld = resolve; else releaseNew = resolve; }),
      open: async id => { assert.equal(id, "replacement"); opened.push(id); return { activeSessionId: id }; },
    } },
    syncActiveAgents() {}, renderAgentSessions() {}, renderOpenedSession() {}, restoreSessionAgentResult() {},
    setAgentSessions: value => { snapshots.push(value.activeSessionId); f.state.activeSessionId = value.activeSessionId; },
    setSystemMessage: message => assert.fail(`stale list errors must not be displayed: ${message}`),
  });
  vm.runInContext(implementation("loadAgentSessions"), f.context);
  const oldLoad = f.context.loadAgentSessions();
  assert.equal(f.state.sessionsLoading, true);
  const replacement = { threadId: "replacement", chatReadiness: { replacement: { previousThreadId: "first", threadId: "replacement" } } };
  assert.equal(f.applyChatReplacement(replacement), true);
  assert.equal(f.state.sessionsLoading, false, "a discarded list must not keep the queued question waiting for its RPC");
  assert.equal(f.state.sessionListLoad, null);
  f.state.codexAvailable = true;
  f.state.codexStatus = { threadId: "replacement" };
  f.flushQueuedChat();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].threadId, "replacement");
  const newLoad = f.context.loadAgentSessions();
  const newOwner = f.state.sessionListLoad;
  releaseOld({ activeSessionId: "first", sessions: [{ id: "first" }] });
  await oldLoad;
  assert.deepEqual(opened, [], "the stale list must be discarded before calling opener");
  assert.deepEqual(snapshots, [], "the stale list must not update UI ownership");
  assert.equal(f.state.activeSessionId, "replacement");
  assert.equal(f.state.sessionListLoad, newOwner);
  assert.equal(f.state.sessionsLoading, true, "the old finally cannot clear a newer list's spinner");
  releaseNew({ activeSessionId: "replacement", sessions: [{ id: "replacement" }] });
  await newLoad;
  assert.deepEqual(opened, ["replacement"]);
  assert.equal(f.state.activeSessionId, "replacement");
  assert.equal(f.state.sessionsLoading, false);
});
