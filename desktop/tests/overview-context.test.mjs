import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { createMarketOverviewService } from "../src/data/market-overview.mjs";
import { normalizeIbkrPortfolio } from "../src/data/ibkr-portfolio.mjs";
import { buildBrokerViews } from "../src/data/broker-portfolios.mjs";
import { buildAnalysisEvidence } from "../src/engine/agent.mjs";
import { attachOverview, brokerSnapshotKey, resolveOverview } from "../src/engine/overview-context.mjs";
import { buildCodexEvidence, buildWorkspaceAdditionalContext, buildWorkspacePrompt, validateWorkspaceEvidenceDelivery } from "../src/engine/codex-workspace.mjs";

const now = Date.parse("2026-12-16T15:00:00Z");
function account(id, ticker, at = now) {
  return normalizeIbkrPortfolio({ account: { id, currency: "USD" }, now: at,
    summary: { netliquidation: { amount: 10000, currency: "USD" }, totalcashvalue: { amount: 8000, currency: "USD" } },
    ledger: { USD: { exchangerate: 1 } },
    positions: [{ acctId: id, conid: 101, assetClass: "STK", ticker, isUS: true, currency: "USD",
      position: 10, mktPrice: 200, mktValue: 2000, avgCost: 190 }], quotes: [] });
}
function fixture() {
  let at = now;
  const service = createMarketOverviewService({ now: () => at });
  const snapshot = service.importCsv("symbol,price,prevClose,asOf\nSPY,101,100,2026-12-16T15:00:00Z\nQQQ,888,900,2026-12-15T15:00:00Z");
  const portfolio = buildBrokerViews({ ibkr: account("U1234567", "AAPL"), ibkrEnabled: true, now }).ibkr;
  portfolio.snapshotKey = brokerSnapshotKey(portfolio);
  return { service, snapshot, portfolio, advance: () => { at += 300001; } };
}
test("two-broker snapshot keys detect newer leg changes, switches and same-clock mark changes", () => {
  const a = account("U1000000", "AAPL", now-30000);
  const b = account("U2000000", "AMD");
  const merged = (ibkr, tick = now) => buildBrokerViews({ longbridge: a, ibkr, ibkrEnabled: true, now: tick }).all;
  const first = merged(b), newer = merged(account("U2000000", "AMD", now+1000), now+1000);
  assert.equal(first.syncedAt, newer.syncedAt);
  assert.notEqual(brokerSnapshotKey(first), brokerSnapshotKey(newer));
  assert.equal(brokerSnapshotKey(first), brokerSnapshotKey(merged(b, now+1000)));
  assert.notEqual(brokerSnapshotKey(first), brokerSnapshotKey(merged(account("U2000001", "AMD"))));
  b.positions[0].lastPrice++;
  assert.notEqual(brokerSnapshotKey(first), brokerSnapshotKey(merged(b)));
});

for (const scope of ["chat", "portfolio"]) {
  test("host-to-wire market delivery is explicit, time-bound and contains only selected evidence: " + scope, async () => {
    const f = fixture(), portfolio = scope === "chat" ? null : f.portfolio;
    const reference = { id: f.snapshot.id, scope, accountKey: portfolio?.snapshotKey,
      brokerScope: portfolio?.brokerScope, groups: ["INJECTED"] };
    const request = { reference, scope, portfolio, service: f.service };
    const overview = resolveOverview(request);
    const run = await buildAnalysisEvidence({ scope, portfolio, task: "盘面", riskBudgetPercent: 0.8 });
    const plain = buildCodexEvidence({ portfolio, run, task: "未选附件" });
    assert.doesNotMatch(JSON.stringify(buildWorkspaceAdditionalContext(plain, buildWorkspacePrompt(plain))), /market-overview/);
    attachOverview(run, overview);
    const evidence = buildCodexEvidence({ portfolio, run, task: "分析" });
    const contexts = buildWorkspaceAdditionalContext(evidence, buildWorkspacePrompt(evidence));
    const encoded = JSON.stringify(contexts);
    assert.match(encoded, /SPY.US/);
    assert.doesNotMatch(encoded, /INJECTED|QQQ.US|U1234567/);
    if (scope === "chat") assert.doesNotMatch(encoded, /AAPL.US/);
    else assert.match(encoded, /AAPL.US/);
    assert.match(encoded, /用户显式附加/);
    validateWorkspaceEvidenceDelivery(evidence, contexts);
    const missing = { ...contexts };
    delete missing["trading-cockpit-evidence-market-overview"];
    assert.throws(() => validateWorkspaceEvidenceDelivery(evidence, missing));
    assert.throws(() => buildWorkspaceAdditionalContext({ ...evidence, analysisScope: "review" }, "test"));
    assert.throws(() => resolveOverview({ ...request, researchThesisId: "thesis" }));
    assert.throws(() => resolveOverview({ ...request, scope: "review" }));
    assert.throws(() => resolveOverview({ ...request, portfolio: { ...f.portfolio, snapshotKey: "changed" } }));
    f.advance();
    assert.throws(() => resolveOverview(request), /过期/);
  });
}
test("holdings-only attachment pins the account without reading quotes", () => {
  const { portfolio } = fixture();
  const reference = { kind: "holdings", scope: "portfolio", brokerScope: "ibkr", accountKey: portfolio.snapshotKey };
  assert.equal(resolveOverview({ reference, scope: "portfolio", portfolio }).market, null);
  assert.throws(() => resolveOverview({ reference, scope: "portfolio", portfolio: { ...portfolio, brokerScope: "all" } }));
});

test("native chart remains hidden on overview across review and health overlay transitions", async () => {
  const main = await readFile(new URL("../main.mjs", import.meta.url), "utf8");
  let shown, bounds = 0;
  const handlers = new Map();
  const context = vm.createContext({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, assertTrustedSender() {},
    workspaceMode: "cockpit", systemHealthOpen: false, tvView: { setVisible: value => { shown = value; } },
    requestTvBounds() { bounds++; } });
  for (const name of ["workspace:set-mode", "health:set-open"]) {
    const start = main.indexOf('  ipcMain.handle("' + name + '"');
    vm.runInContext(main.slice(start, main.indexOf("\n  ipcMain.handle(", start+1)), context);
  }
  const mode = value => handlers.get("workspace:set-mode")({}, { mode: value });
  await mode("overview");
  assert.equal(shown, false);
  await handlers.get("health:set-open")({}, { open: true });
  await mode("review");
  await mode("overview");
  await handlers.get("health:set-open")({}, { open: false });
  assert.equal(shown, false);
  assert.equal(bounds, 0);
  await mode("cockpit");
  assert.equal(shown, true);
  assert.equal(bounds, 1);
});
