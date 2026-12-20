import { createHash } from "node:crypto";
import { marketOverviewEvidence } from "../data/market-overview.mjs";

// A combined view's oldest timestamp can stay unchanged across many updates
// of the other broker. Exclude only the moving freshness clock from the key.
export function brokerSnapshotKey(view) {
  if (!view) return null;
  const payload = [
    view.brokerScope, view.syncedAt, view.missingBrokers, view.valuationSchemaVersion,
    view.valuationGate?.hash, view.account, view.positions, view.fx,
    view.brokerAccounts?.map(a => [a.broker, a.scopeId, a.syncedAt, a.netAssets,
      a.totalCash, a.buyPower, a.initMargin, a.maintenanceMargin, a.valuationGate?.hash]),
  ];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

// The renderer supplies references only. Resolve and verify both snapshots
// against the host before sending a single turn. Never consult the service
// for ordinary requests or attach today's tape to historical review evidence.
export function resolveOverview({ reference, scope, portfolio, researchThesisId, service }) {
  if (!reference || !["portfolio", "chat"].includes(scope) || researchThesisId
    || reference.scope !== scope || (scope === "chat" && (portfolio || reference.accountKey != null))) {
    throw new Error("请在独立的盘面或组合对话中分析，不与研究主线或复盘混用。");
  }
  if (scope === "portfolio" && (!portfolio?.snapshotKey || reference.accountKey !== portfolio.snapshotKey
    || reference.brokerScope !== portfolio.brokerScope)) {
    throw new Error("账户范围或持仓已更新，请回到总览重新选择。");
  }
  if (scope === "portfolio" && reference.kind === "holdings" && reference.id == null) return { market: null };
  const snapshot = service.read();
  if (!snapshot?.id || snapshot.id !== reference.id || !snapshot.coverage?.valid) {
    throw new Error("盘面已更新或过期，请核对后重新选择。");
  }
  const market = marketOverviewEvidence(snapshot);
  if (!market) throw new Error("暂时没有可用的盘面报价。");
  return {
    market,
    receipt: {
      id: snapshot.id, provider: snapshot.provider, source: snapshot.source, asOf: snapshot.asOf,
      fetchedAt: snapshot.fetchedAt, expiresAt: snapshot.expiresAt, coverage: snapshot.coverage,
      tradeDate: snapshot.tradeDate, status: snapshot.status,
    },
  };
}

export function attachOverview(run, { market, receipt }) {
  run.context.marketOverview = receipt;
  run.analysisContext.marketOverview = market;
  run.evidence.push({
    source: receipt.source, tool: "local:market-overview", timestamp: receipt.asOf,
    records: receipt.coverage.valid, status: receipt.status === "ready" ? "succeeded" : "degraded",
    summary: `美股 ETF 代理，较前收涨跌。可比 ${receipt.coverage.valid}/${receipt.coverage.total}，缺失或过期项不参与比较。`,
  });
}
