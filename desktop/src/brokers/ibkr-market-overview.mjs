import { randomInt } from "node:crypto";
import { IBApi } from "@stoqey/ib/dist/api/api.js";
import { EventName } from "@stoqey/ib/dist/api/data/enum/event-name.js";

// TWS Watchlist snapshot tick IDs, including their delayed equivalents.
// https://www.interactivebrokers.com/docs/tws-api/doc/md/streaming-data
// Keep each triplet together. A timestamp from the other data type cannot
// establish the age of a quote. Never substitute a local receipt time.
const INFORMATIONAL = new Set([2104, 2106, 2107, 2108, 2158, 10167]);
const FATAL = new Set([326, 502, 504, 1100, 1101, 1102, 1300]);

function quoteFromTicks({ symbol, type, fields, failed }) {
  if (failed || [2, 4].includes(type)) return null;
  const live = [4, 9, 45], delayed = [68, 75, 88];
  const hasLive = live.some((id) => fields.has(id));
  const hasDelayed = delayed.some((id) => fields.has(id));
  if (hasLive === hasDelayed || (type === 3 && hasLive) || (type === 1 && hasDelayed)) return null;
  const [price, prevClose, timestamp] = hasDelayed ? delayed : live;
  return { symbol, last_done: fields.get(price), prev_close: fields.get(prevClose),
    timestamp: fields.get(timestamp), delayed: hasDelayed };
}

/**
 * Independent one-shot, loopback-only ETF quotes. No account identifier or
 * portfolio API is needed. No streaming or paid regulatory snapshots. TWS
 * sends some unsolicited events on startup, which this client ignores.
 */
export function readTwsMarketOverview({
  port, symbols, signal, factory = (options) => new IBApi(options), partialAfterMs = 14_500,
}) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (!Number.isInteger(port) || port < 1024 || port > 65535
        || !Array.isArray(symbols) || !symbols.length || symbols.length > 40
        || new Set(symbols).size !== symbols.length
        || !symbols.every((s) => typeof s === "string" && /^[A-Z]{1,5}\.US$/.test(s))) {
      throw new Error("TWS 行情请求无效。");
    }
    const api = factory({ host: "127.0.0.1", port, clientId: randomInt(7100, 1_000_000) });
    const pending = new Map();
    const quotes = [];
    let started = false, finished = false;
    // TWS normally sends tickSnapshotEnd after 11 seconds. One silent
    // contract must not discard other *completed* observations. Never
    // salvage partial results after an abort or a connection failure.
    const cutoff = setTimeout(() => {
      if (quotes.length) finish(true);
    }, partialAfterMs);
    function finish(ok) {
      if (finished) return;
      finished = true;
      clearTimeout(cutoff);
      signal.removeEventListener("abort", abort);
      try { api.disconnect(); } catch {}
      if (ok) resolve(quotes);
      else reject(new Error("未完成 TWS 行情快照。"));
    }
    function abort() { finish(false); }
    function complete(id) {
      const row = pending.get(id);
      if (!row) return;
      pending.delete(id);
      const quote = quoteFromTicks(row);
      if (quote) quotes.push(quote);
      if (!pending.size) finish(true);
    }
    signal.addEventListener("abort", abort, { once: true });
    const on = (event, fn) => api.on(event, (...args) => {
      if (finished) return;
      try { fn(...args); } catch { finish(false); }
    });
    on(EventName.error, (_error, code, id) => {
      if (INFORMATIONAL.has(code)) return;
      if (FATAL.has(code) || !pending.has(id)) return finish(false);
      pending.get(id).failed = true;
      complete(id);
    });
    on(EventName.disconnected, abort);
    on(EventName.marketDataType, (id, type) => {
      const row = pending.get(id);
      if (!row) return;
      if (![1, 3].includes(type) || (row.type != null && row.type !== type)) row.failed = true;
      row.type = type;
    });
    on(EventName.tickPrice, (id, field, price) => {
      if ([4, 9, 68, 75].includes(field)) pending.get(id)?.fields.set(field, price);
    });
    on(EventName.tickString, (id, field, timestamp) => {
      if (field === 45 || field === 88) pending.get(id)?.fields.set(field, timestamp);
    });
    on(EventName.tickGeneric, (id, field, value) => {
      if (field === 49 && value > 0 && pending.has(id)) pending.get(id).failed = true;
    });
    on(EventName.tickSnapshotEnd, complete);
    // The API sends this handshake event automatically. Its value is unused.
    on(EventName.nextValidId, () => {
      if (started) return;
      started = true;
      symbols.forEach((symbol, i) => pending.set(1000 + i, { symbol, fields: new Map() }));
      api.reqMarketDataType(3);
      for (const [id, { symbol }] of pending) {
        if (finished) return;
        const contract = { symbol: symbol.slice(0, -3), secType: "STK", currency: "USD", exchange: "SMART" };
        api.reqMktData(id, contract, "", true, false);
      }
    });
    try { api.connect(); } catch { finish(false); }
  });
}
