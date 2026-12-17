import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../renderer/renderer.js", import.meta.url), "utf8");
const functions = [
  "brokerName", "brokerIsBusy", "renderBrokerOverview", "setBrokers", "refreshBrokerScope",
  "connectLongbridge", "isLongbridgeConnectionStatus", "setLongbridgeStatus", "longbridgeSyncMessage",
  "setSystemMessage", "esc", "updateAgentSubmitState", "chatCanQueue", "submitAgentTask", "handlePromptKeydown",
].map(name => {
  const start = source.search(new RegExp("(?:async )?function " + name + "\\("));
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf("\n}", start) + 2);
}).join("\n");

function snapshot(longbridge = {}, key = "one") {
  const ibkr = { snapshotKey: key, account: { netAssets: 100 }, totals: { cashRatio: 0.2 } };
  return {
    longbridge: { connected: false, connecting: false, syncing: false, error: null, ...longbridge },
    ibkr: { config: { enabled: true }, state: "connected" },
    views: { longbridge: null, ibkr, all: ibkr },
  };
}

function fixture() {
  const nodes = { "#ibkr-port": { dataset: { loaded: "true" } }, "#ibkr-account": {},
    "#ibkr-connection-state": {}, "#broker-overview": {} };
  const elements = { longbridgeChip: {}, connect: {}, refresh: {}, agentSubmit: {}, agentCancel: {},
    systemMessage: {}, agentInput: { value: "test" }, riskBudget: { value: "0.8" }, candidateSymbol: { value: "" } };
  const sent = [], rendered = [], view = {};
  const state = { brokerBusy: new Set(), brokerScope: "ibkr", analysisScope: "portfolio",
    codexAvailable: true, activeSessionId: "current", agentSessions: [], sessionViews: new Map([["current", view]]) };
  const canSend = attachment => attachment.reference.accountKey === state.portfolio.snapshotKey;
  const context = vm.createContext({
    state, elements, api: { brokers: {} }, $: id => nodes[id], document: { querySelectorAll: () => [] },
    money: String, percent: String, portfolioTrustSnapshot: () => ({ state: "fresh" }),
    setPortfolio(value) { state.portfolio = value; rendered.push(value); context.updateAgentSubmitState(); },
    window: { cockpitOverview: { canSend, updateAttachment: a => !!a && !canSend(a) } },
    activeOperationForThread: () => null, closePromptSuggestions() {}, selectedPosition: () => null,
    normalizeCandidateSymbol: String, ensureSessionView: () => view, startAgentOperation: r => sent.push(r),
  });
  vm.runInContext(functions, context);
  context.setLongbridgeStatus({ state: "disconnected" });
  context.setBrokers(snapshot());
  let submission;
  elements.agentForm = { requestSubmit() { submission = context.submitAgentTask({ preventDefault() {} }); } };
  const shortcut = async () => {
    context.handlePromptKeydown({ metaKey: true, key: "Enter", preventDefault() {} });
    await submission;
  };
  return { context, state, elements, sent, rendered, view, shortcut, row: () => nodes["#broker-overview"].innerHTML.split('data-refresh-broker="longbridge"')[0] };
}

test("Longbridge connection, balance sync and missing balance stay distinct; IBKR remains usable", () => {
  const { context: c, elements: e, rendered, row } = fixture();
  c.setBrokers(snapshot({ connected: true, connecting: true }));
  assert.match(row(), /连接中/);
  assert.doesNotMatch(row(), /同步中/);
  assert.equal(e.connect.disabled, true);
  assert.equal(e.refresh.disabled, false);
  assert.equal(e.agentSubmit.disabled, false);
  c.setBrokers(snapshot({ connected: true, syncing: true }));
  assert.match(row(), /同步中/);
  assert.equal(e.connect.textContent, "长桥已连接");
  c.setBrokers(snapshot({ connected: true, error: "Longbridge account_balance returned no account records." }));
  c.setLongbridgeStatus({ state: "error", message: "长桥持仓同步失败" });
  assert.equal(e.connect.textContent, "长桥已连接");
  assert.match(e.longbridgeChip.innerHTML, /已连接.*同步失败/);
  assert.match(row(), /未收到长桥账户余额/);
  assert.doesNotMatch(row(), /同步中|account_balance/);
  assert.equal(e.connect.disabled, false);
  assert.equal(rendered.length, 1, "Longbridge-only updates must not remount unchanged IBKR holdings");
  c.setBrokers(snapshot({ connected: true }));
  assert.doesNotMatch(row(), /同步失败/);
  c.setLongbridgeStatus({ state: "reauth_required" });
  c.setBrokers(snapshot({ connected: true }));
  assert.equal(e.connect.textContent, "升级只读授权");
});

test("Longbridge reconnect and refresh exclude duplicates, release on failure and retain other errors", async () => {
  const { context: c, elements: e, state } = fixture();
  let finish, attempts = 0;
  c.api.connectLongbridge = () => new Promise(resolve => { finish = resolve; attempts++; });
  c.api.brokers.refresh = async () => { attempts++; throw new Error("刷新失败"); };
  const connection = c.connectLongbridge();
  await c.refreshBrokerScope("longbridge");
  await c.refreshBrokerScope("all");
  await c.connectLongbridge();
  assert.equal(attempts, 1);
  assert.equal(e.connect.disabled, true);
  assert.equal(e.refresh.disabled, false);
  c.setSystemMessage("保存失败", "error");
  finish({ ok: false, error: "连接失败" });
  await connection;
  assert.equal(e.connect.disabled, false);
  await c.refreshBrokerScope("longbridge");
  assert.equal(attempts, 2);
  assert.equal(state.brokerBusy.size, 0);
  c.setLongbridgeStatus({ state: "connected" });
  assert.equal(e.systemMessage.textContent, "保存失败");
});

test("only a stale connection notice is cleared; an older reply cannot replace a newer IBKR snapshot", async () => {
  const { context: c, state, elements: e } = fixture();
  const error = { broker: "longbridge", ok: false, error: "长桥未连接，请先完成只读授权。" };
  c.api.brokers.refresh = async () => ({ results: [error], brokers: snapshot() });
  await c.refreshBrokerScope("longbridge");
  assert.match(e.systemMessage.textContent, /未连接/);
  c.setBrokers(snapshot({ connected: true }));
  assert.doesNotMatch(e.systemMessage.textContent, /未连接/);
  let finish;
  c.api.brokers.refresh = () => new Promise(resolve => { finish = resolve; });
  const refresh = c.refreshBrokerScope("longbridge");
  c.setBrokers(snapshot({ connected: true }, "two"));
  finish({ results: [error], brokers: snapshot() });
  await refresh;
  assert.equal(state.portfolio.snapshotKey, "two");
  assert.doesNotMatch(e.systemMessage.textContent, /未连接/);
  assert.equal(e.connect.disabled, false);
});

test("keyboard and button honor the same guard, account and snapshot checks during Longbridge work", async () => {
  const { context: c, state, elements: e, view, sent, shortcut } = fixture();
  c.setBrokers(snapshot({ connected: true, syncing: true }));
  view.overview = { reference: { accountKey: "one" } };
  assert.equal(e.agentSubmit.disabled, false);
  await shortcut();
  assert.equal(sent[0].requestExtras.overview.accountKey, "one");
  c.setBrokers(snapshot({ connected: true, syncing: true }, "two"));
  assert.equal(e.agentSubmit.disabled, true);
  await shortcut();
  view.overview = null;
  state.codexAvailable = false;
  await shortcut();
  assert.equal(e.agentSubmit.disabled, true);
  state.codexAvailable = true;
  state.brokerScope = "all";
  await shortcut();
  assert.equal(e.agentSubmit.disabled, true);
  assert.equal(sent.length, 1);
  state.analysisScope = "chat";
  await shortcut();
  assert.equal(e.agentSubmit.disabled, false);
  assert.equal(sent[1].scope, "chat");
});
