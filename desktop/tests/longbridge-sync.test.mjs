import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { LongbridgeClient, extractToolData } from "../src/mcp/longbridge-client.mjs";
import { AuthorizationGenerationGate } from "../src/data/authorization-generation.mjs";
import { PortfolioService } from "../src/data/portfolio-service.mjs";

const account = { currency: "USD", net_assets: "10000", total_cash: "9000", buy_power: "9000" };
const holdings = { _outcome: "data", list: [{ stock_info: [
  { symbol: "DEMO.US", market: "US", currency: "USD", quantity: "10", cost_price: "90" },
] }] };
const rates = { _outcome: "data", exchanges: [{ base_currency: "USD", other_currency: "USD", average_rate: 1 }] };
const array = items => ({ _outcome: "array", items });

function setup() {
  const saved = [];
  const store = { async get() { return null; }, async set(k,v) { if (k === "portfolioSnapshot") saved.push(v); } };
  const broker = new LongbridgeClient({ store });
  broker.transport = { async close() {} };
  const responses = {
    account_balance: array([account]), exchange_rate: rates, stock_positions: holdings,
    quote: array([{ symbol: "DEMO.US", last_done: "100", timestamp: String(Math.floor(Date.now()/1000)) }]),
  };
  broker.client = { async callTool({name}) {
    assert.ok(Object.hasOwn(responses, name));
    return { structuredContent: responses[name], content: [{ type: "text", text: "[]" }] };
  } };
  for (const name of Object.keys(responses)) broker.tools.set(name, {});
  return { broker, saved, responses, service: new PortfolioService({ longbridge: broker, store }) };
}

test("v2 array results deliver USD balance and quote through the read-only client to the cache", async () => {
  const {service, saved, responses} = setup();
  const p = await service.refresh();
  assert.equal(p.account.netAssets,10000);
  assert.equal(p.positions.length,1);
  assert.equal(p.positions[0].marketValueBase,1000);
  assert.equal(saved.length,1);
  responses.account_balance = {items:[account]};
  assert.equal((await service.refresh()).account.netAssets,10000);
  responses.account_balance = array([account,account]);
  await assert.rejects(service.refresh(),/duplicate USD/);
  assert.equal(saved.length,2);
});

test("schema, empty, business and truncation failures do not use parallel text, zero balances or a partial account", async () => {
  const {broker, service, responses, saved} = setup();
  for (const [bad, pattern] of [
    [array([]),/未返回账户余额记录/],
    [{ unsupported: [] },/余额格式无法识别/],
    [array({}),/未通过校验/],
    [{_outcome:"unvalidated",unvalidated:[account]},/未通过校验/],
    [{_outcome:"jq",jq_result:[account]},/未通过校验/],
    [{_outcome:"error",items:[account]},/返回错误/],
    [{_outcome:"error",error_code:301604,message:"no balance access",items:[account]},/301604/],
    [{...array([account]),_truncated:{total:2}},/截断/],
  ]) {
    responses.account_balance=bad;
    await assert.rejects(service.refresh(),pattern);
    assert.equal(saved.length,0);
    assert.equal(broker.connected,true);
  }
  const objectData={_outcome:"data",items:[account]};
  assert.equal(extractToolData({structuredContent:objectData},"stock_positions"),objectData);
  assert.throws(()=>extractToolData({structuredContent:array([])},"stock_positions"),/未通过校验/);
  assert.throws(()=>extractToolData({_meta:{_truncated:{}},content:[{type:"text",text:"[]"}]},"account_balance"),/截断/);
  assert.deepEqual(extractToolData({content:[{type:"text",text:JSON.stringify([account])}]},"account_balance"),[account]);
});

test("a stuck balance query expires once, releases the shared lock, and cannot overwrite a later refresh", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  let resolve, stuckSignal, balanceCalls = 0;
  const stuck = new Promise(r => { resolve = r; });
  const states=[], saved=[];
  const service = new PortfolioService({
    refreshTimeoutMs: 45_000,
    longbridge: {endpoint:"https://mcp.longbridge.com/v2",async call(name,args,{signal}) {
      if (name==="stock_positions") return {list:[]};
      if (name==="exchange_rate") return rates;
      if (name==="account_balance") {
        if (++balanceCalls>1) return [account];
        stuckSignal = signal;
        return stuck;
      }
      assert.fail("unplanned tool");
    }},
    store: {async get() { return null; },async set(key,v) { if (key==="portfolioSnapshot") saved.push(v); }},
    onStatus: s=>states.push(s.state),
  });
  const pending = Promise.all([service.refresh(),service.refresh()].map(p=>assert.rejects(p,{code:"LONGBRIDGE_REFRESH_TIMEOUT"})));
  assert.equal(balanceCalls,1);
  t.mock.timers.tick(45_000);
  await pending;
  assert.equal(stuckSignal.aborted,true);
  await service.refresh();
  const settled = states.slice();
  resolve([{...account,net_assets:"77777"}]);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(states,settled);
  assert.equal(saved.length,1);
  assert.equal(saved[0].account.netAssets,10000);
});

test("host publishes bounded Longbridge sync states independently from IBKR and clears the failure on retry", async () => {
  const main = await readFile(new URL("../main.mjs",import.meta.url),"utf8");
  const code = (start,end) => main.slice(main.indexOf(start),main.indexOf(end,main.indexOf(start)));
  const snapshots=[];
  const gate = new AuthorizationGenerationGate();
  let attempts=0;
  const ctx = vm.createContext({
    longbridgeAuthorizationLifecycle:gate, longbridgeSync:null, longbridgeSyncError:null,
    portfolio:null, longbridge:{connected:false, connecting:null, async connect() {
      this.connecting=Promise.resolve();
      await this.connecting;
      this.connected=true;this.connecting=null;
    }},
    ibkr:{config:{enabled:true},status:()=>({state:"connected"})},
    portfolioService:{async refresh({commitGuard}) {
      assert.equal(commitGuard(),true);
      if (++attempts===1) throw Object.assign(new Error("未返回账户余额"),{code:"LONGBRIDGE_BALANCE_EMPTY"});
      return {status:"live"};
    }},
    safeSend:(_,s)=>snapshots.push(s),buildBrokerViews:()=>({}),
    async activatePortfolioLedgerScope(){},currentPortfolioLedgerScopeId:()=>"local",
    refreshedPortfolioAuthorization:new WeakMap(),
  });
  vm.runInContext(code("async function connectLongbridgeForHost(", "async function activatePortfolioLedgerScope(")
    +code("function brokerUiSnapshot()", "function assertTrustedSender("),ctx);
  await ctx.connectLongbridgeForHost({interactive:false});
  assert.equal(snapshots[0].longbridge.connecting,true);
  assert.equal(snapshots.at(-1).longbridge.connected,true);
  const first=ctx.refreshPortfolioFromLongbridge();
  assert.equal(ctx.refreshPortfolioFromLongbridge(),first);
  assert.equal(snapshots.at(-1).longbridge.syncing,true);
  await assert.rejects(first,/未返回账户余额/);
  assert.equal(snapshots.at(-1).longbridge.syncing,false);
  assert.equal(snapshots.at(-1).longbridge.error,"未返回账户余额");
  assert.equal(snapshots.at(-1).longbridge.connected,true);
  await ctx.refreshPortfolioFromLongbridge();
  assert.equal(snapshots.at(-1).longbridge.error,null);
  assert.equal(snapshots.at(-1).longbridge.syncing,false);
  assert.ok(snapshots.every(s=>s.ibkr.state==="connected"));
  assert.equal(attempts,2);
});
