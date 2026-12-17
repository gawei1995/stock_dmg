import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readTwsMarketOverview } from "../src/brokers/ibkr-market-overview.mjs";
import {
  createMarketOverviewService, marketOverviewCsvTemplate, marketOverviewEvidence,
} from "../src/data/market-overview.mjs";
import { isUsTradingDay, usCloseMinute, expectedLastCompletedTradingDate } from "../src/engine/market-evidence.mjs";

const AT = Date.parse("2026-12-16T15:00:00Z");
const now = () => AT;
const header = "symbol,price,prevClose,asOf";
const sample = header + "\nSPY.US,110,100,2026-12-16T15:00:00Z";
const quote = (symbol, extra = {}) => ({
  symbol, timestamp: String(AT / 1000), last_done: "110", prev_close: "100", trade_status: 0, ...extra,
});
const bridge = (call) => ({ connected: true, supports: (name) => name === "quote", call, connectionGeneration: 0 });
const client = () => ({ state: "connected", config: { transport: "tws", port: 7496, enabled: true }, generation: 1 });
const rows = (snapshot) => snapshot.groups.flatMap((group) => group.rows);
const find = (snapshot, symbol) => rows(snapshot).find((row) => row.symbol === symbol);

test("NYSE early closes do not roll to July 2 and a Saturday New Year does not close Dec 31", () => {
  for (const date of ["2026-07-02", "2027-07-02", "2027-12-31"]) {
    assert.equal(isUsTradingDay(date), true);
    assert.equal(usCloseMinute(date), 960);
  }
  assert.equal(isUsTradingDay("2026-07-03"), false);
  assert.equal(isUsTradingDay("2027-07-05"), false);
  assert.equal(usCloseMinute("2028-07-03"), 780);
  assert.equal(usCloseMinute("2026-12-24"), 780);
  assert.equal(expectedLastCompletedTradingDate({ analysisTime: "2026-07-02T19:00:00Z" }), "2026-07-01");
  assert.equal(expectedLastCompletedTradingDate({ analysisTime: "2028-01-02T12:00:00Z" }), "2027-12-31");
});

test("basket has stable coverage, directional counts and one bounded quote call with no automatic access", async () => {
  let calls = 0;
  const longbridge = bridge(async (name, { symbols }, { signal, timeoutMs }) => {
    calls++;
    assert.equal(name, "quote");
    assert.equal(new Set(symbols).size, 28);
    assert.equal(symbols.length, 28);
    assert.equal(timeoutMs, 12_000);
    assert.equal(signal.aborted, false);
    return { list: symbols.map((symbol, i) => quote(symbol, {
      last_done: i === 0 ? "90" : i === 1 ? "100" : "110", timestamp: i === 0 ? AT - 5_000 : AT,
      post_market: { last_done: 800, timestamp: AT }, note: "secret", trade_status: i % 2 ? "Normal" : "0",
    })) };
  });
  const service = createMarketOverviewService({ longbridge, now });
  assert.equal(service.read().status, "idle");
  assert.equal(calls, 0);
  const result = await service.refresh();
  assert.equal(calls, 1);
  assert.equal(result.status, "ready");
  assert.equal(result.session, "regular");
  assert.equal(result.provider, "longbridge");
  assert.deepEqual(result.groups.map((group) => group.id), ["us", "global", "sector", "assets"]);
  assert.deepEqual(result.coverage, { total: 28, valid: 28, stale: 0, missing: 0, invalid: 0, up: 26, down: 1, flat: 1, delayed: 0 });
  assert.equal(result.groups[2].coverage.valid, 11);
  assert.equal(result.asOf, "2026-12-16T14:59:55.000Z");
  assert.equal(result.expiresAt, "2026-12-16T15:04:55.000Z");
  assert.equal(result.fetchedAt, "2026-12-16T15:00:00.000Z");
  assert.equal(find(result, "SPY.US").changePct, -10);
  assert.equal(find(result, "QQQ.US").changePct, 0);
  assert.equal(find(result, "XLK.US").changePct, 10);
  assert.doesNotMatch(JSON.stringify(result), /secret|post_market/);
  result.groups[0].rows[0].price = 1;
  assert.equal(service.read().id, result.id);
  assert.equal(find(service.read(), "SPY.US").price, 90);
});

test("unknown, stale, conflicting and malformed marks never become a zero move or enter the model", async () => {
  const longbridge = bridge(() => ({ secu_quote: [
    quote("SPY.US"), quote("SPY.US"), quote("QQQ.US", { prev_close: 0 }),
    quote("IWM.US", { last_done: false }), quote("RSP.US", { timestamp: AT - 300_000 }),
    quote("IWF.US", { timestamp: AT + 1 }), quote("IWD.US", { timestamp: null }),
    quote("EEM.US"), quote("EEM.US", { last_done: 125 }), quote("XLK.US", { currency: "EUR" }),
    quote("XLU.US", { trade_status: "Suspended" }), quote("GLD.US", { timestamp: "2026-12-16T09:00:00-05:00" }),
    quote("XLF.US", { last_done: Number.MAX_VALUE }), quote("USO.US", { prev_close: "NaN" }),
    quote("UNTRUSTED.US"), { message: "private" }, null,
  ] }));
  const result = await createMarketOverviewService({ longbridge, now }).refresh();
  assert.equal(result.status, "partial");
  assert.equal(result.coverage.valid, 1);
  assert.equal(result.coverage.up, 1);
  assert.equal(result.coverage.flat, 0);
  assert.equal(result.coverage.invalid, 10);
  assert.equal(result.coverage.stale, 1);
  assert.equal(find(result, "QQQ.US").changePct, null);
  assert.equal(find(result, "EEM.US").status, "invalid");
  assert.equal(find(result, "EWJ.US").status, "missing");
  assert.equal(find(result, "RSP.US").status, "stale");
  assert.equal(find(result, "GLD.US").status, "invalid");
  const evidence = marketOverviewEvidence(result);
  assert.deepEqual(rows(evidence).map((row) => row.symbol), ["SPY.US"]);
  assert.doesNotMatch(JSON.stringify(result), /UNTRUSTED|private/);
});

test("manual CSV is atomic, bounded and typed, with explicit provenance and no live lookup", () => {
  const service = createMarketOverviewService({ now });
  const template = marketOverviewCsvTemplate();
  assert.equal(template.split("\n").length, 29);
  const result = service.importCsv(template.replace("SPY.US,,,", "spy,105.6,100,2026-12-16T10:00:00-05:00"));
  assert.equal(result.provider, "csv");
  assert.match(result.source, /未独立核验/);
  assert.equal(result.coverage.valid, 1);
  assert.equal(find(result, "SPY.US").price, 105.6);
  assert.match(marketOverviewEvidence(result).basis, /手动输入/);
  const invalid = [
    null, [], template, "s,p,c,t\nSPY,100,99,2026-12-16T15:00:00Z", "a".repeat(33_000),
    sample.replace("SPY.US", "AAPL.US"), sample.replace("SPY.US", "SPY.HK"),
    sample.replace("SPY.US", "=secret()"), sample.replace("110", "1e6"),
    sample.replace("110", "0"), sample.replace("110", "1,110"), sample.replace("110", "-110"),
    sample.replace("110", ""), sample.replace("110", "1\x00secret"),
    sample.replace("Z", ""), sample.replace("Z", "+15:00"), sample.replace("15:00:00", "24:00:00"),
    sample.replace("15:00:00", "15:01:00"), sample.replace("12-16", "02-30"), sample.replace("12-16", "12-13"),
    sample + "\nspy,106,100,2026-12-16T15:00:00Z", sample + "\nQQQ.US,=secret(),100,2026-12-16T15:00:00Z",
  ];
  for (const text of invalid) {
    assert.throws(() => service.importCsv(text), (error) => !error.message.includes("secret"));
    assert.equal(service.read().id, result.id);
  }
  service.clear("longbridge");
  assert.equal(service.read().id, result.id);
  service.clear();
  assert.equal(service.read().status, "idle");
});

test("per-quote aging changes the evidence key at the earliest expiry without refetching", () => {
  let clock = AT;
  const service = createMarketOverviewService({ now: () => clock });
  const first = service.importCsv(sample + "\nQQQ,100,110,2026-12-16T14:58:00Z");
  assert.equal(first.expiresAt, "2026-12-16T15:03:00.000Z");
  clock += 179_999;
  assert.equal(first.id, service.read().id);
  clock++;
  const second = service.read();
  assert.notEqual(first.id, second.id);
  assert.equal(second.coverage.valid, 1);
  assert.equal(second.asOf, first.fetchedAt);
  assert.equal(second.coverage.down, 0);
  clock += 120_000;
  assert.equal(service.read().status, "stale");
  assert.equal(service.read().expiresAt, null);
  assert.equal(marketOverviewEvidence(service.read()), null);
});

test("weekend, US early close and DST boundaries preserve only observations near the most recent close", () => {
  let clock = Date.parse("2026-11-28T01:00:00Z");
  const service = createMarketOverviewService({ now: () => clock });
  const result = service.importCsv(header + "\nSPY,110,100,2026-11-27T18:00:00Z\nQQQ,90,100,2026-11-27T17:15:00Z");
  assert.equal(result.session, "closed");
  assert.equal(result.tradeDate, "2026-11-27");
  assert.equal(result.expiresAt, "2026-11-30T14:30:00.000Z");
  assert.equal(result.coverage.valid, 1);
  assert.equal(result.coverage.stale, 1);
  assert.throws(() => service.importCsv(header + "\nSPY,110,100,2026-11-27T18:30:00Z"), /常规/);
  clock = Date.parse(result.expiresAt);
  assert.equal(service.read().status, "stale");
  clock = Date.parse("2026-03-08T19:00:00Z");
  const dst = service.importCsv(header + "\nSPY,110,100,2026-03-06T21:00:00Z");
  assert.equal(dst.expiresAt, "2026-03-09T13:30:00.000Z");
});

test("no silent connections, gateway reads, credential leaks, or arbitrary providers", async () => {
  let calls = 0;
  const longbridge = bridge(() => { calls++; throw new Error("secret"); });
  const ibkr = client();
  const service = createMarketOverviewService({ now, longbridge, ibkr, twsRead: () => { calls++; } });
  longbridge.connected = false;
  assert.equal((await service.refresh()).status, "unavailable");
  longbridge.connected = true;
  longbridge.connecting = Promise.resolve();
  assert.equal((await service.refresh()).status, "unavailable");
  longbridge.connecting = null;
  longbridge.supports = () => false;
  await service.refresh();
  ibkr.state = "disconnected";
  await service.refresh("ibkr");
  ibkr.state = "connected";
  ibkr.config.transport = "gateway";
  await service.refresh("ibkr");
  assert.throws(() => service.refresh("https://example.com"));
  assert.equal(calls, 0);
  longbridge.supports = () => true;
  const first = service.importCsv(sample);
  const failed = await service.refresh();
  assert.equal(calls, 1);
  assert.equal(failed.fetchedAt, first.fetchedAt);
  assert.equal(failed.provider, "csv");
  assert.equal(failed.status, "stale");
  assert.equal(marketOverviewEvidence(failed), null);
  assert.doesNotMatch(JSON.stringify(failed), /secret/);
});

test("parallel reads coalesce, late broker results never overwrite an import, clear or a changed configuration", async () => {
  const calls = [];
  function hold({ signal }) {
    return new Promise((resolve) => calls.push({ signal, resolve }));
  }
  const longbridge = bridge((_tool, _args, options) => hold(options));
  const ibkr = client();
  const service = createMarketOverviewService({ longbridge, ibkr, now, twsRead: hold });
  const first = service.refresh();
  assert.equal(service.refresh(), first);
  const second = service.refresh("ibkr");
  assert.equal(calls.length, 2);
  assert.ok(calls[0].signal.aborted);
  service.clear("ibkr");
  assert.ok(calls[1].signal.aborted);
  await Promise.all([first, second]);
  assert.equal(service.read().status, "idle");
  const third = service.refresh("ibkr");
  ibkr.generation++;
  calls[2].resolve([quote("SPY.US")]);
  assert.equal((await third).status, "idle");
  const fourth = service.refresh();
  const csv = service.importCsv(sample);
  for (const call of calls) call.resolve([quote("QQQ.US")]);
  await fourth;
  assert.equal(service.read().id, csv.id);
  const fifth = service.refresh();
  calls.at(-1).resolve([quote("QQQ.US")]);
  assert.equal((await fifth).provider, "longbridge");
  longbridge.connectionGeneration++;
  assert.equal(service.read().status, "idle");
});

test("a disconnect during TWS startup settles its own refresh and allows a retry", async () => {
  let calls = 0;
  const service = createMarketOverviewService({ ibkr: client(), now, twsRead({ signal }) {
    if (++calls === 1) {
      service.clear("ibkr");
      assert.ok(signal.aborted);
    }
    return [quote("SPY.US")];
  } });
  assert.equal((await service.refresh("ibkr")).status, "idle");
  assert.equal((await service.refresh("ibkr")).coverage.valid, 1);
  assert.equal(calls, 2);
});

test("overall timeout aborts even an unresponsive source and never retries", async () => {
  let calls = 0, signal;
  const longbridge = bridge((_name, _args, options) => {
    calls++; signal = options.signal;
    return new Promise(() => {});
  });
  const service = createMarketOverviewService({ now, longbridge, timeoutMs: 10 });
  const result = await service.refresh();
  assert.equal(result.status, "unavailable");
  assert.match(result.message, /超时/);
  assert.ok(signal.aborted);
  assert.equal(calls, 1);
});

function mockTws(ticks) {
  const api = new EventEmitter(), calls = [];
  api.connect = () => {
    api.emit("managedAccounts", "secret");
    api.emit("nextValidId", 1);
    api.emit("nextValidId", 2);
  };
  api.reqMarketDataType = (type) => calls.push(["data", type]);
  api.reqMktData = (id, contract, ...args) => {
    calls.push(["quote", contract, ...args]);
    ticks(api, id, contract.symbol);
  };
  api.disconnect = () => calls.push(["disconnect"]);
  const factory = (options) => { calls.push(["factory", options]); return api; };
  return { api, calls, twsRead: (input) => readTwsMarketOverview({ ...input, factory }) };
}

test("TWS snapshots are loopback, non-regulatory and independent of accounts, with separate delayed tick IDs", async () => {
  let clock = AT;
  const { calls, twsRead } = mockTws((api, id, symbol) => {
    const delay = symbol === "QQQ", mix = symbol === "IWM";
    if (["SPY", "QQQ", "IWM", "IWD", "RSP", "TLT", "GLD"].includes(symbol)) {
      api.emit("marketDataType", id, delay ? 3 : symbol === "RSP" ? 2 : 1);
      api.emit("tickPrice", id, delay ? 68 : 4, 101);
      api.emit("tickPrice", id, delay ? 75 : 9, 100);
      if (symbol !== "IWD") api.emit("tickString", id, delay || mix ? 88 : 45, String(AT / 1000 - (delay ? 900 : 0)));
      if (symbol === "GLD") api.emit("tickGeneric", id, 49, 1);
      if (symbol === "TLT") api.emit("error", new Error("secret"), 200, id);
    }
    api.emit("tickSnapshotEnd", id);
    api.emit("tickPrice", id, 4, 500);
  });
  const service = createMarketOverviewService({ ibkr: client(), now: () => clock, twsRead });
  const result = await service.refresh("ibkr");
  assert.equal(result.provider, "ibkr");
  assert.equal(result.coverage.valid, 2);
  assert.equal(result.coverage.delayed, 1);
  assert.equal(find(result, "QQQ.US").delayed, true);
  assert.equal(find(result, "QQQ.US").changePct, 1);
  assert.equal(find(result, "SPY.US").price, 101);
  assert.equal(find(result, "IWD.US").status, "invalid");
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.equal(calls[0][1].host, "127.0.0.1");
  assert.equal(calls[0][1].port, 7496);
  assert.ok(calls[0][1].clientId > 0);
  assert.deepEqual(calls[1], ["data", 3]);
  assert.equal(calls.length, 31);
  for (const [name, contract, ...args] of calls.slice(2, -1)) {
    assert.equal(name, "quote");
    assert.deepEqual(contract, { symbol: contract.symbol, secType: "STK", currency: "USD", exchange: "SMART" });
    assert.deepEqual(args, ["", true, false]);
  }
  assert.deepEqual(calls.at(-1), ["disconnect"]);
  clock += 300_000;
  assert.equal(service.read().status, "stale");
});

test("TWS timeout disconnects once, with no reads after later callbacks", async () => {
  const { api, calls, twsRead } = mockTws(() => {});
  const service = createMarketOverviewService({ ibkr: client(), now, twsRead, timeoutMs: 10 });
  assert.match((await service.refresh("ibkr")).message, /超时/);
  api.emit("nextValidId", 2);
  api.emit("error", new Error("secret"), 502);
  assert.equal(calls.filter(([name]) => name === "disconnect").length, 1);
  assert.equal(calls.length, 31);
});

test("one silent TWS contract does not drop other completed snapshots or admit unfinished ticks", async () => {
  const { twsRead } = mockTws((api, id, symbol) => {
    api.emit("tickPrice", id, 4, 102);
    api.emit("tickPrice", id, 9, 100);
    api.emit("tickString", id, 45, String(AT / 1000));
    if (symbol !== "QQQ") api.emit("tickSnapshotEnd", id);
  });
  const service = createMarketOverviewService({ ibkr: client(), now,
    twsRead: (input) => twsRead({ ...input, partialAfterMs: 10 }) });
  const result = await service.refresh("ibkr");
  assert.equal(result.status, "partial");
  assert.equal(result.coverage.valid, 27);
  assert.equal(find(result, "QQQ.US").status, "missing");
});
