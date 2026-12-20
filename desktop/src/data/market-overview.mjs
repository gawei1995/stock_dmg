import { createHash } from "node:crypto";
import { readTwsMarketOverview } from "../brokers/ibkr-market-overview.mjs";
import { isUsTradingDay, usCloseMinute } from "../engine/market-evidence.mjs";

// Fixed US-listed USD proxies, independent of the selected broker, holdings
// and watchlists. Nothing supplied by the renderer can expand this request.
const GROUPS = [
  ["us", "美股宽基与风格", {
    SPY: "标普 500", QQQ: "纳斯达克 100", IWM: "美国小盘", RSP: "标普等权", IWF: "美国成长", IWD: "美国价值",
  }],
  ["global", "全球市场", {
    ACWI: "全球股票", EWH: "香港", MCHI: "中国", EWJ: "日本", VGK: "欧洲", EEM: "新兴市场",
  }],
  ["sector", "美股行业", {
    XLK: "科技", XLC: "通信服务", XLY: "可选消费", XLP: "必需消费", XLF: "金融",
    XLV: "医疗", XLI: "工业", XLE: "能源", XLB: "材料", XLRE: "房地产", XLU: "公用事业",
  }],
  ["assets", "债券与商品", {
    IEF: "美国中期国债", TLT: "美国长期国债", HYG: "高收益债", GLD: "黄金", USO: "原油期货",
  }],
].map(([id, label, symbols]) => ({
  id, label, rows: Object.entries(symbols).map(([ticker, name]) => ({ symbol: ticker + ".US", label: name })),
}));
const SYMBOLS = new Set(GROUPS.flatMap((group) => group.rows.map((row) => row.symbol)));
const SOURCES = { longbridge: "长桥行情", ibkr: "IBKR TWS 快照", csv: "手动导入 · 未独立核验" };
const CSV_HEADER = "symbol,price,prevClose,asOf";
const ET = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const OPEN = 570;
const MINUTE = 60_000;

function eastern(ms) {
  const parts = Object.fromEntries(ET.formatToParts(ms).map(({ type, value }) => [type, value]));
  return { date: [parts.year, parts.month, parts.day].join("-"), minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

function adjacentTradingDate(date, step) {
  const day = new Date(date + "T12:00:00Z");
  do { day.setUTCDate(day.getUTCDate() + step); }
  while (!isUsTradingDay(day.toISOString().slice(0, 10)));
  return day.toISOString().slice(0, 10);
}

// The offset at noon UTC applies to the entire regular session on a US
// trading day, including the first Monday after a DST change.
function sessionTime(date, minute) {
  const ref = Date.parse(date + "T12:00:00Z");
  return ref + (minute - eastern(ref).minute) * MINUTE;
}

function marketClock(now) {
  const { date, minute } = eastern(now);
  const tradeDate = isUsTradingDay(date) && minute >= OPEN ? date : adjacentTradingDate(date, -1);
  const close = sessionTime(tradeDate, usCloseMinute(tradeDate));
  const regular = now < close;
  return {
    tradeDate, close, session: regular ? "regular" : "closed",
    boundary: regular ? close : sessionTime(adjacentTradingDate(tradeDate, 1), OPEN),
  };
}

function parseInstant(value, csv) {
  if (!csv && ["number", "string"].includes(typeof value) && /^(?:\d{10}|\d{13})$/.test(value)) {
    return Number(value) * (String(value).length === 10 ? 1000 : 1);
  }
  // No local-time interpretation, impossible dates, 24:00 rollover, or
  // ambiguous date-only strings. A malformed timestamp cannot age into use.
  if (typeof value !== "string" || !/^20\d\d-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value)) return NaN;
  const date = value.slice(0, 10);
  if (!Number.isFinite(Date.parse(value)) || new Date(date).toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(value);
}

function priceNumber(value) {
  if (typeof value === "string" && /^\d{1,9}(?:\.\d{1,10})?$/.test(value)) value = Number(value);
  return typeof value === "number" && value > 0 && value < 1e9 ? value : null;
}

function normalizeQuote(quote, timestamp, provider) {
  const price = priceNumber(quote.last_done);
  const prevClose = priceNumber(quote.prev_close);
  const at = parseInstant(quote.timestamp, provider === "csv");
  const status = quote.trade_status;
  if (status != null && status !== 0 && !(typeof status === "string" && /^(?:0|normal|normalstatus|trading)$/i.test(status))) {
    return { reason: "交易状态异常" };
  }
  if (quote.currency != null && quote.currency !== "USD") return { reason: "币种不符" };
  if (!price || !prevClose) return { reason: "现价或前收缺失或无效" };
  if (!Number.isFinite(at) || at > timestamp) return { reason: "报价时间缺失、无效或晚于获取时间" };
  const { date } = eastern(at);
  if (!isUsTradingDay(date) || at < sessionTime(date, OPEN) || at > sessionTime(date, usCloseMinute(date))) {
    return { reason: "不在美股常规时段" };
  }
  const changePct = (price - prevClose) / prevClose * 100;
  if (!Number.isFinite(changePct)) return { reason: "无法计算涨跌幅" };
  return { price, prevClose, asOf: new Date(at).toISOString(), changePct, delayed: quote.delayed === true };
}

function normalizeBatch(payload, timestamp, provider) {
  const rows = Array.isArray(payload) ? payload : payload?.list ?? payload?.quotes ?? payload?.secu_quote;
  if (!Array.isArray(rows) || rows.length > 500) throw new Error("行情响应格式异常。");
  const result = new Map();
  for (const row of rows) {
    const symbol = row?.symbol;
    if (!SYMBOLS.has(symbol)) continue;
    const quote = normalizeQuote(row, timestamp, provider);
    const previous = result.get(symbol);
    if (!previous) result.set(symbol, quote);
    else if (JSON.stringify(previous) !== JSON.stringify(quote)) result.set(symbol, { reason: "同一标的重复报价不一致" });
  }
  return result;
}

export function marketOverviewCsvTemplate() {
  return [CSV_HEADER, ...[...SYMBOLS].map((symbol) => symbol + ",,,")].join("\n");
}

function parseCsv(text, timestamp) {
  if (typeof text !== "string" || text.length > 32_768 || /[^\x20-\x7e\r\n]/.test(text)) {
    throw new Error("请粘贴 32 KB 以内的英文逗号分隔行情。");
  }
  const [header, ...rows] = text.trim().split(/\r?\n/);
  if (header !== CSV_HEADER || rows.length > 100) throw new Error("请按模板保留首行 symbol,price,prevClose,asOf。");
  const result = new Map(), seen = new Set();
  for (const [i, row] of rows.entries()) {
    if (!row.trim()) continue;
    const fields = row.split(",").map((field) => field.trim());
    const [raw, price, prevClose, asOf] = fields;
    const symbol = raw.toUpperCase().replace(/\.US$/, "") + ".US";
    const prefix = "第 " + (i + 2) + " 行";
    if (fields.length !== 4 || !SYMBOLS.has(symbol)) throw new Error(prefix + "请使用模板中的代码和四列格式。");
    if (seen.has(symbol)) throw new Error(prefix + "标的重复。");
    seen.add(symbol);
    if (!price && !prevClose && !asOf) continue;
    const quote = normalizeQuote({ last_done: price, prev_close: prevClose, timestamp: asOf }, timestamp, "csv");
    if (quote.reason) throw new Error(prefix + quote.reason + "。请使用正数价格和带时区的 ISO 时间。");
    result.set(symbol, quote);
  }
  if (!result.size) throw new Error("请至少填写一行完整行情。");
  return result;
}

function assess(row, quote, clock, now, failed) {
  const empty = { ...row, price: null, prevClose: null, changePct: null, asOf: null, delayed: false };
  if (!quote) return { ...empty, status: "missing", reason: "缺少报价" };
  if (quote.reason) return { ...empty, status: "invalid", reason: quote.reason };
  const at = Date.parse(quote.asOf);
  const limit = quote.delayed ? 20 : 5;
  const expires = clock.session === "regular" ? Math.min(at + limit * MINUTE, clock.boundary) : clock.boundary;
  const reason = failed ? "刷新失败，保留旧报价"
    : at > now ? "本机时间早于报价"
      : eastern(at).date !== clock.tradeDate ? "非最近交易日"
        : clock.session === "closed" && at < clock.close - MINUTE ? "缺少收盘前最后一分钟报价"
          : now >= expires ? "盘中报价已超过 " + limit + " 分钟" : null;
  return { ...row, ...quote, status: reason ? "stale" : "valid", reason,
    expiresAt: reason ? null : new Date(expires).toISOString() };
}

function coverage(rows) {
  const counts = { total: rows.length, valid: 0, stale: 0, missing: 0, invalid: 0, up: 0, down: 0, flat: 0, delayed: 0 };
  for (const row of rows) {
    counts[row.status]++;
    if (row.status !== "valid") continue;
    if (row.delayed) counts.delayed++;
    counts[row.price > row.prevClose ? "up" : row.price < row.prevClose ? "down" : "flat"]++;
  }
  return counts;
}

function snapshot(record, error, now) {
  const clock = marketClock(now);
  const groups = GROUPS.map((group) => {
    const rows = group.rows.map((row) => assess(row, record?.quotes.get(row.symbol), clock, now, error != null));
    return { id: group.id, label: group.label, rows, coverage: coverage(rows) };
  });
  const rows = groups.flatMap((group) => group.rows), counts = coverage(rows);
  const valid = rows.filter((row) => row.status === "valid");
  const provider = record?.provider ?? error?.provider ?? null;
  const status = counts.total === counts.valid ? "ready" : counts.valid ? "partial" : counts.stale ? "stale"
    : provider ? "unavailable" : "idle";
  const messages = {
    idle: "选择行情来源或粘贴行情。仅在手动更新时读取。",
    unavailable: "没有可比较的常规盘报价，请检查行情权限、交易时段和时间戳。",
    stale: "仅有旧报价，请更新后比较。", partial: "只统计有效报价，缺失和过期项已排除。",
    ready: "全部样本均有可比较的报价。",
  };
  const result = {
    provider, source: SOURCES[provider] ?? null, status,
    fetchedAt: record?.fetchedAt ?? null, tradeDate: clock.tradeDate, session: clock.session,
    asOf: valid.map((row) => row.asOf).sort()[0] ?? null,
    expiresAt: valid.map((row) => row.expiresAt).sort()[0] ?? null,
    coverage: counts, groups,
  };
  return {
    ...result, id: record ? createHash("sha256").update(JSON.stringify(result)).digest("hex") : null,
    message: error ? error.message + (counts.stale ? "仅保留上次报价供参考。" : "") : messages[status],
  };
}

/** A minimized, host-only projection. Never include raw CSV, error text,
 * broker metadata or stale quotes in the model input. */
export function marketOverviewEvidence(value) {
  if (!value?.id || !value.coverage.valid || !["ready", "partial"].includes(value.status)) return null;
  const { id, provider, source, status, fetchedAt, tradeDate, session, asOf, expiresAt, coverage, groups } = value;
  return {
    id, provider, source, status, fetchedAt, tradeDate, session, asOf, expiresAt, coverage,
    basis: "美国上市美元 ETF / 商品基金代理，非本地指数、现货或全市场广度。常规盘报价较前收百分比，非总回报。"
      + "盘外仅采用最近常规盘最后一分钟至收盘时刻的报价，不认定为正式收盘价。"
      + "可能延时且各行异步，asOf 为最早有效报价。缺失或过期不补零，不用于计仓。"
      + (provider === "csv" ? "用户手动输入的价格和时间未经外部核验。" : ""),
    groups: groups.map((group) => ({
      label: group.label, coverage: group.coverage,
      rows: group.rows.filter((row) => row.status === "valid")
        .map(({ symbol, label, price, prevClose, changePct, asOf, delayed }) => ({ symbol, label, price, prevClose, changePct, asOf, delayed })),
    })),
  };
}

function failureMessage(provider, error) {
  const source = SOURCES[provider];
  if (error?.kind === "timeout") return source + "读取超时，请稍后重试。";
  if (error?.kind === "permission") return "当前长桥行情权限不足，可改用其他来源。";
  if (error?.kind === "security") return "长桥安全校验失败，已停止读取。";
  if (error?.kind === "auth") return "长桥授权已失效，请检查连接。";
  if (error?.kind === "rate_limit") return "长桥请求频繁，请稍后再试。";
  return source + "读取失败，请检查连接和行情权限。";
}

/** In-memory, manual-only snapshots. The most recent explicit choice wins.
 * A refresh failure never re-dates a prior observation or splices sources. */
export function createMarketOverviewService({
  longbridge, ibkr, now = Date.now, twsRead = readTwsMarketOverview, timeoutMs = 16_000,
} = {}) {
  let current = null, pending = null, error = null;
  const generation = (provider) => provider === "ibkr" ? ibkr?.generation
    : provider === "longbridge" ? longbridge?.connectionGeneration : null;

  function clear(provider) {
    if (!provider || current?.provider === provider) current = null;
    if (!provider || error?.provider === provider) error = null;
    if (pending && (!provider || pending.provider === provider)) {
      const previous = pending;
      pending = null;
      previous.controller.abort();
    }
  }
  function read() {
    if (current && generation(current.provider) !== current.generation) current = null;
    return snapshot(current, error, now());
  }
  function importCsv(text) {
    const at = now(), quotes = parseCsv(text, at);
    clear();
    current = { quotes, fetchedAt: new Date(at).toISOString(), provider: "csv", generation: null };
    return read();
  }
  async function fetchBatch({ provider, controller: { signal } }) {
    const symbols = [...SYMBOLS];
    if (provider === "ibkr") {
      if (ibkr?.state !== "connected" || !ibkr.config?.enabled || ibkr.config.transport !== "tws") {
        return { message: "请先连接 IBKR TWS；此处不使用 Client Portal Gateway。" };
      }
      return { payload: await twsRead({ port: ibkr.config.port, symbols, signal }) };
    }
    // LongbridgeClient.call would otherwise attempt a silent reconnect.
    if (!longbridge?.connected || longbridge.connecting || longbridge.disconnecting || !longbridge.supports("quote")) {
      return { message: "请先连接长桥并确认行情权限。" };
    }
    return { payload: await longbridge.call("quote", { symbols }, { signal, timeoutMs: Math.min(12_000, timeoutMs) }) };
  }
  async function load(request) {
    const { provider, controller } = request;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const active = () => request === pending && request.generation === generation(provider);
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener("abort", () => reject({ kind: "timeout" }), { once: true });
    });
    try {
      const { payload, message } = await Promise.race([fetchBatch(request), aborted]);
      if (active()) {
        if (message) {
          error = { provider, message };
        } else {
          const at = now(), quotes = normalizeBatch(payload, at, provider);
          if (!quotes.size || (current && ![...quotes.values()].some((quote) => !quote.reason))) {
            error = { provider, message: SOURCES[provider] + "没有可用报价，请检查常规盘时间和行情权限。" };
          } else {
            current = { quotes, fetchedAt: new Date(at).toISOString(), provider, generation: request.generation };
            error = null;
          }
        }
      }
    } catch (cause) {
      if (active()) error = { provider, message: failureMessage(provider, cause) };
    } finally {
      clearTimeout(timeout);
      if (pending === request) pending = null;
    }
    return read();
  }
  function refresh(provider = "longbridge") {
    if (!["ibkr", "longbridge"].includes(provider)) throw new Error("请选择可用行情来源。");
    const epoch = generation(provider);
    if (pending?.provider === provider && pending.generation === epoch) return pending.promise;
    const previous = pending;
    const request = { provider, generation: epoch, controller: new AbortController() };
    pending = request;
    previous?.controller.abort();
    // A disconnect may synchronously clear or supersede the request while
    // aborting the prior transport or starting the next one.
    if (pending !== request) return Promise.resolve(read());
    request.promise = load(request);
    return request.promise;
  }
  return { read, refresh, importCsv, clear };
}
