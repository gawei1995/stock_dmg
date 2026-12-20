// Synthetic, network-denied, memory-only desktop integration. Use the actual
// preload (including the native surface routing), never a user profile.
const electron = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const args = process.argv.slice(2);
const interactive = args.includes("--interactive");
const evidence = process.env.COCKPIT_SYNTHETIC_EVIDENCE;
const baseline = args.includes("--baseline");
if (evidence) fs.mkdirSync(evidence, {recursive:true});
const renderer = path.resolve(args.find(a => !a.startsWith("--")) || path.join(__dirname, "../renderer"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "overview-synthetic-"));
electron.app.setPath("userData", path.join(root, "profile"));
electron.app.on("window-all-closed", () => electron.app.quit());
electron.app.whenReady().then(async () => {
  const { normalizeIbkrPortfolio } = await import("../src/data/ibkr-portfolio.mjs");
  const { buildBrokerViews } = await import("../src/data/broker-portfolios.mjs");
  const { createMarketOverviewService, marketOverviewCsvTemplate } = await import("../src/data/market-overview.mjs");
  const { usCloseMinute } = await import("../src/engine/market-evidence.mjs");
  const { brokerSnapshotKey, resolveOverview, attachOverview } = await import("../src/engine/overview-context.mjs");
  const { buildAnalysisEvidence } = await import("../src/engine/agent.mjs");
  const { buildCodexEvidence, buildWorkspaceAdditionalContext, buildWorkspacePrompt } = await import("../src/engine/codex-workspace.mjs");
  const { ResearchThesisStore } = await import("../src/data/research-thesis-store.mjs");
  const register = (name, fn) => electron.ipcMain.handle(name, (_ev, req) => fn(req));
  const memory = new Map();
  const store = new ResearchThesisStore({ store: { get: async key => structuredClone(memory.get(key)),
    set: async (key, data) => memory.set(key, structuredClone(data)) } });
  const snapshot = async () => ({ ...await store.snapshot({ includeArchived: true }), accountScopeId: "synthetic", reviewCycles: [] });
  register("research:snapshot", async () => ({ ok: true, snapshot: await snapshot() }));
  register("research:create", async request => ({ ok: true, thesis: await store.create(request), snapshot: await snapshot() }));
  const { LongbridgeClient } = await import("../src/mcp/longbridge-client.mjs");
  const { PortfolioService } = await import("../src/data/portfolio-service.mjs");
  const { tradingViewChartUrl } = await import("../src/security/navigation.mjs");
  const acctId = "U0000001";
  const stocks = ["AAPL","TSM","MSFT","TLT","AMD","NVDA","COST","CRM","AMZN","JPM","UBER","PFE","F","INTC","XOM","KO","NKE","DIS"];
  const lbStocks = ["AAPL","META","PLTR","BABA","AVGO","GOOG","NFLX","ORCL"];
  const p = normalizeIbkrPortfolio({ account: { id: acctId, currency: "USD" }, now: Date.now(),
    summary: { netliquidation: { amount: 24200, currency: "USD" }, totalcashvalue: { amount: 3500, currency: "USD" } },
    ledger: { USD: { exchangerate: 1 } },
    positions: stocks.map((ticker,i) => ({ acctId, ticker, conid: 100+i, assetClass: "STK",
      isUS: true, currency: "USD", position: 10, mktPrice: 200-10*i, mktValue: 10*(200-10*i), avgCost: 113 })), quotes: [] });
  const views = buildBrokerViews({ ibkr: p, ibkrEnabled: true });
  for (const view of Object.values(views)) if (view) view.snapshotKey = brokerSnapshotKey(view);
  const ibkr = { state: "connected", generation: 1, config: { transport: "tws", enabled: true, port: 7496 } };
  const brokers = { views, ibkr, longbridge: { connected:true, syncing:false } };
  const lbStore = { get: async () => null, set: async () => {} };
  const longbridge = new LongbridgeClient({ store:lbStore });
  longbridge.transport = { async close() {} };
  let failBalance = true, failQuote = false, lbRefreshes = 0;
  const array = items => ({_outcome:"array", items});
  const lbResponses = {
    account_balance: () => array(failBalance ? [] : [{currency:"USD",net_assets:"10000",total_cash:"2280",buy_power:"2280"}]),
    exchange_rate: () => ({_outcome:"data",exchanges:[{base_currency:"USD",other_currency:"USD",average_rate:1}]}),
    stock_positions: () => ({_outcome:"data",list:[{stock_info:lbStocks.map(ticker => ({
      symbol:ticker+".US",market:"US",currency:"USD",quantity:"10",cost_price:"90",
    }))}]}),
    quote: ({symbols}) => {
      if (failQuote) throw new Error("synthetic quote failure");
      return array(symbols.map((symbol,i) => ({symbol, timestamp:quoteTime(), last_done:100-i, prev_close:99})));
    },
  };
  for (const tool of Object.keys(lbResponses)) longbridge.tools.set(tool, {});
  longbridge.client = { async callTool({name, arguments:params}) {
    return {structuredContent:lbResponses[name](params),content:[]};
  } };
  const portfolioService = new PortfolioService({longbridge, store:lbStore});
  register("brokers:refresh", async ({scope}) => {
    assert.equal(scope,"longbridge");
    lbRefreshes++;
    brokers.longbridge.syncing = true;
    win.webContents.send("cockpit:brokers",brokers);
    await new Promise(resolve => setTimeout(resolve,150));
    try {
      const lb = await portfolioService.refresh();
      Object.assign(views,buildBrokerViews({ibkr:p,ibkrEnabled:true,longbridge:lb}));
      for (const view of Object.values(views)) view.snapshotKey = brokerSnapshotKey(view);
      brokers.longbridge.error = "";
    } catch (e) { brokers.longbridge.error = e.message; }
    brokers.longbridge.syncing = false;
    win.webContents.send("cockpit:brokers",brokers);
    const error = brokers.longbridge.error;
    return {ok:!error,brokers,results:[{broker:scope,ok:!error,error}]};
  });
  const sessions = [{ id: "synthetic-0", name: "隔离验收 · 合成持仓", runState: "idle" }];
  const list = () => ({ sessions, activeSessionId: sessions.at(-1).id });
  const capabilities = () => ({ available: true, ready: true, readOnlyGuardReady: true, skills: [], tools: [], apps: [],
    chatReadiness: { state: "ready" }, modelPolicy: { selection: "latest_xhigh", effort: "xhigh" } });
  const modes = [], turns = [], charts = [], failures = [];
  let quoteLoads = 0, network = 0;
  function quoteTime() {
    const { session, tradeDate } = createMarketOverviewService().read();
    const noon = Date.parse(tradeDate + "T12:00:00Z");
    const hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/New_York" }).format(noon));
    return session === "regular" ? Date.now()-1000 : noon + (usCloseMinute(tradeDate) - hour*60) * 60000;
  }
  let interrupt = false;
  const service = createMarketOverviewService({ ibkr, longbridge, twsRead: async ({ symbols }) => {
    quoteLoads++;
    const timestamp = quoteTime();
    if (interrupt) {
      service.clear("ibkr");
      win.webContents.send("cockpit:overview-reset","ibkr");
      return [];
    }
    return symbols.slice(0,-1).map((symbol,i) => ({ symbol, timestamp, last_done: 100 + ((i*7+2)%17-8)/5, prev_close: 100 }));
  } });
  register("cockpit:get-initial-state", () => ({ brokers, codex: capabilities(), longbridge: { connected: true }, storage: { encrypted: true } }));
  register("workspace:set-mode", ({mode}) => { modes.push(mode); return {ok:true, mode}; });
  register("tv:load-symbol", symbol => { charts.push(new URL(tradingViewChartUrl("https://www.tradingview.com/markets/",symbol)).searchParams.get("symbol")); return {ok:true}; });
  register("technical:radar:snapshot", () => ({radar:{}}));
  register("overview:read", () => ({snapshot: service.read(), template: marketOverviewCsvTemplate()}));
  register("overview:refresh", async value => {
    try { return await service.refresh(value); }
    catch (error) { failures.push(error.message); throw error; }
  });
  register("overview:import", value => service.importCsv(value));
  register("agent:capabilities", capabilities);
  register("agent:sessions:list", list);
  register("agent:sessions:open", ({threadId}) => ({ ...list(), activeSessionId: threadId, transcript: [] }));
  register("agent:sessions:create", request => {
    const session = { id: "synthetic-" + sessions.length, name: request.name, runState: "idle" };
    sessions.push(session); return { ...list(), session };
  });
  register("agent:run", async request => {
    const { scope, brokerScope, task, threadId, operationId } = request;
    assert.equal(threadId, list().activeSessionId);
    const portfolio = scope === "chat" ? null : views[brokerScope];
    const resolved = resolveOverview({ reference: request.overview, scope, portfolio, service });
    const run = await buildAnalysisEvidence({ scope, portfolio, task, riskBudgetPercent: 0.8 });
    if (portfolio) Object.assign(run.context, { brokerScope, brokerSnapshotKey: portfolio.snapshotKey });
    if (resolved.market) attachOverview(run, resolved);
    const evidence = buildCodexEvidence({ run, task, portfolio });
    const wire = JSON.stringify(buildWorkspaceAdditionalContext(evidence, buildWorkspacePrompt(evidence)));
    if (resolved.market) assert.match(wire, /SPY\.US/);
    else assert.doesNotMatch(wire, /SPY\.US/);
    if (portfolio) assert.match(wire, /AAPL.US/); else assert.doesNotMatch(wire, /AAPL.US|U0000001/);
    turns.push(scope === "chat" ? "market" : resolved.market ? "combined" : "holdings");
    run.operationId = operationId;
    run.conclusion = { headline: "合成盘面验收", body: "已核对盘面覆盖和所选证据。仅供隔离测试，无真实模型请求。", posture: "隔离合成数据" };
    run.modelAnalysis = { threadId, requestedSkills: [], toolEvents: [], modelRequest: { model: "synthetic", effort: "xhigh" } };
    return run;
  });
  const win = new electron.BrowserWindow({ show: false, width: 1440, height: 940, webPreferences: {
    preload: path.join(renderer,"../preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false,
  } });
  win.webContents.session.webRequest.onBeforeRequest({urls:["http://*/*","https://*/*","ws://*/*","wss://*/*"]}, (_event, cb) => { network++; cb({cancel:true}); });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("console-message", (_event, details) => {
    if (details.level === "error") { failures.push(details.message); console.error(details.message); }
  });
  await win.loadFile(path.join(renderer,"index.html"));
  win.show();
  win.focus();
  const js = code => win.webContents.executeJavaScript(code);
  const wait = async (expr) => {
    const start = Date.now();
    while (!await js(expr)) {
      if (Date.now()-start > 7000) throw new Error("未达到 " + expr + " " + await js('[document.querySelector("#ov-status").innerText,document.querySelector("#system-message").innerText,document.querySelector("#ov-tape").innerText.slice(0,120)].join(" / ")'));
      await new Promise(r => setTimeout(r,40));
    }
  };
  const frame = () => js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const all = (selector, property) => js(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}), el => el.${property})`);
  const shown = selector => js(`(() => {
    const el=${q(selector)};
    if (!el) return false;
    const r=el.getBoundingClientRect(), p=document.querySelector("#overview").getBoundingClientRect();
    return r.width>0 && r.height>0 && r.top>=p.top-1 && r.bottom<=p.bottom+1 &&
      el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
  })()`);
  const capture = async name => {
    if (!evidence) return;
    await frame();
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(evidence,name+".png"),image.toPNG());
  };
  let clicks = 0, wheels = 0;
  const click = async (selector, reveal=true) => {
    const el = q(selector);
    if (reveal) await js(`${el}?.scrollIntoView({block:"nearest",inline:"nearest"})`);
    await frame();
    const point = await js(`(() => {
      const el=${el};
      if (!el || el.disabled) return null;
      const r=el.getBoundingClientRect(), x=Math.floor(r.x+r.width/2), y=Math.floor(r.y+r.height/2);
      return r.width && r.height && el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
    })()`);
    if (!point) await capture("unexpected-hit-target");
    assert.ok(point,"missing, disabled or obscured: "+selector);
    win.webContents.sendInputEvent({type:"mouseMove",...point});
    for (const type of ["mouseDown","mouseUp"]) win.webContents.sendInputEvent({type,button:"left",clickCount:1,...point});
    clicks++;
    // Input and executeJavaScript use different queues. Wait for the next
    // paint before measuring the new geometry or reading an async route.
    await frame();
  };
  async function wheel(deltaY) {
    const metrics = () => js(`(() => {
      const el=document.querySelector("#overview"),r=el.getBoundingClientRect();
      const x=Math.floor(r.x+r.width/2),y=Math.floor(r.y+r.height*.7);
      return {x,y,top:el.scrollTop,max:el.scrollHeight-el.clientHeight,hit:document.elementFromPoint(x,y)?.tagName};
    })()`);
    await frame();
    const before = await metrics();
    for (let i=0; i<12; i++) {
      const {x,y,top,max} = await metrics();
      if (i && (deltaY < 0 ? top>=max-1 && top>before.top : top<1 && top<before.top)) return;
      win.webContents.sendInputEvent({type:"mouseMove",x,y});
      win.webContents.sendInputEvent({type:"mouseWheel",deltaY:Math.sign(deltaY)*480,deltaX:0,canScroll:true,x,y});
      wheels++;
      await new Promise(resolve=>setTimeout(resolve,70));
    }
    await capture("unexpected-scroll");
    assert.fail("Wheel did not reach edge: "+JSON.stringify({before,after:await metrics(),deltaY}));
  }
  const provider = async value => {
    await js(`(() => {const select=${q("#ov-provider")};select.value=${JSON.stringify(value)};select.dispatchEvent(new Event("change",{bubbles:true}))})()`);
  };
  const refresh = async () => {
    await click("#ov-refresh");
    await wait('!document.querySelector("#ov-refresh").disabled');
  };
  const selectBroker = name => click(`[data-broker-scope=${name}]`);
  const holdings = () => all(".ov-row","dataset.holding");
  const selected = symbol => `${q(".ov-row[aria-pressed=true]")}?.dataset.holding === "${symbol}" && ${q(".position-row.selected")}?.dataset.symbol === "${symbol}"`;
  const quoteCell = symbol => `.ov-tiles [data-quote="${symbol}"]`;
  const chartButton = symbol => `.ov-detail [data-chart="${symbol}"]`;
  const goHoldings = () => click("#ov-jumps [aria-controls=ov-exposure]");
  const goTop = () => click("#show-overview");
  const layout = [];
  async function resize(width,height) {
    win.setSize(width,height);
    await frame();
    const result = await js('["#overview",".chart-toolbar","#ov-tape","#ov-exposure","#ov-agenda"].map(selector => { const el=document.querySelector(selector); return [selector,el.clientWidth,el.scrollWidth]; })');
    for (const [name,size,scroll] of result) assert.ok(size>0 && scroll<=size+1, name+" overflow: "+JSON.stringify(result));
    layout.push({width,height,center:result[0][1]});
  }
  await wait('!document.querySelector("#overview").hidden && document.querySelector("#ov-agenda [data-agenda-action=record]") && !document.querySelector("#new-agent-session").disabled');
  assert.equal(quoteLoads,0);
  assert.equal(modes.at(-1),"overview");
  await selectBroker("ibkr");
  await resize(1100,760);
  if (baseline) {
    await refresh();
    await click('[data-group="all"]');
    await click(quoteCell("SPY.US"));
    const old = { input:stocks.length, rendered:(await holdings()).length, chartVisible:await shown(chartButton("SPY.US")),layout };
    await capture("before-market");
    await wheel(-1800);
    await capture("before-holdings");
    await click('[data-group="global"]');
    const symbols = await all(".ov-tiles [data-quote]","dataset.quote");
    old.moversOutsideGroup = (await all(".ov-ends button","dataset.quote")).filter(symbol => !symbols.includes(symbol));
    console.log(JSON.stringify(old));
    if (evidence) fs.writeFileSync(path.join(evidence,"before.json"),JSON.stringify(old,null,2));
    win.destroy();
    electron.app.quit();
    return;
  }
  // Before refreshing TWS, grouping and record entry must still work.
  await click('[data-group="global"]');
  await click(quoteCell("EWJ.US"));
  assert.ok(await shown(chartButton("EWJ.US")));
  assert.equal(await js('document.querySelector("#ov-market-ai").disabled'),true);
  await click("[data-close-detail]",false);
  assert.equal(await js("document.activeElement.dataset.quote"),"EWJ.US");
  await refresh();
  await wait('!document.querySelector("#ov-combined-ai").disabled');
  assert.equal(quoteLoads,1);
  const verifiedGroups = {};
  for (const [id,count] of Object.entries({focus:12,us:6,global:6,sector:11,assets:5,all:28})) {
    await click(`[data-group="${id}"]`);
    const symbols = await all(".ov-tiles [data-quote]","dataset.quote");
    assert.equal(new Set(symbols).size,count,id);
    const expected = service.read().groups.flatMap(g=>g.rows).filter(r=>symbols.includes(r.symbol)&&r.status==="valid").sort((a,b)=>b.changePct-a.changePct);
    assert.equal(await js(`${q(".ov-pulse b")}.textContent`),expected.length+"/"+count);
    const extremes = await all(".ov-ends button","dataset.quote");
    assert.deepEqual(extremes,[expected[0].symbol,expected.at(-1).symbol]);
    for (const symbol of extremes) {
      await click(`.ov-ends [data-quote="${symbol}"]`);
      assert.ok(await shown(chartButton(symbol)),id+" mover: "+symbol);
      await click("[data-close-detail]",false);
    }
    for (const symbol of symbols) {
      await click(quoteCell(symbol));
      if (!await shown(chartButton(symbol))) {
        await capture("unexpected-detail");
        const actual = await js('document.querySelector(".ov-detail b")?.innerText');
        assert.fail(id+" offscreen chart: "+symbol+" rendered: "+actual);
      }
      assert.ok(await shown(`.ov-detail [data-record="${symbol}"]`),id+" offscreen record: "+symbol);
      assert.equal(await js(`document.activeElement === ${q(quoteCell(symbol))}`),true);
      assert.equal(await js(`${q(".ov-detail b")}.textContent.split(" ")[0]`),symbol);
      if (id==="all" && symbol==="SPY.US") await capture("after-market");
      if (id==="global" && symbol==="MCHI.US") await capture("global");
      if (symbol==="USO.US") assert.match(await js(`${q(".ov-detail")}.innerText`),/缺少报价/);
      if (id==="all" && symbol==="USO.US") {
        await resize(1440,940);
        assert.ok(await shown(chartButton(symbol)));
        await resize(1100,760);
      }
      if (id==="global" && symbol==="EWH.US") {
        for (const type of ["keyDown","keyUp"]) win.webContents.sendInputEvent({type,keyCode:"Escape"});
        await wait('!document.querySelector(".ov-detail")');
      } else await click("[data-close-detail]",false);
      assert.equal(await js("document.activeElement.dataset.quote"),symbol);
    }
    verifiedGroups[id] = {symbols,extremes};
  }
  await click('[data-group="focus"]');
  await click(quoteCell("SPY.US"));
  await click(chartButton("SPY.US"),false);
  await wait('document.querySelector("#overview").hidden');
  assert.equal(modes.at(-1),"cockpit");
  assert.deepEqual(charts,["SPY"]);
  await goTop();
  await wait('!document.querySelector("#overview").hidden');
  assert.ok(await shown(chartButton("SPY.US")));
  await click('.ov-detail [data-record="SPY.US"]',false);
  await wait('document.body.dataset.workspaceMode==="review" && document.querySelector("#research-create-symbol").value==="SPY.US"');
  await click("#workspace-cockpit");
  await wait('!document.querySelector("#cockpit-grid").hidden');
  await click("[data-close-detail]");
  // No JS repositioning between the wheel gesture and the last-row hit.
  assert.deepEqual(await holdings(), stocks.map(ticker=>ticker+".US"));
  await goTop();
  assert.equal(await shown('[data-holding="DIS.US"]'),false);
  await wheel(-2000);
  await click('[data-holding="DIS.US"]',false);
  await wait(selected("DIS.US"));
  assert.equal(await js('document.activeElement.dataset.holding'),"DIS.US");
  await capture("after-holdings");
  await wheel(2000);
  await goHoldings();
  for (const symbol of await holdings()) {
    await click(`[data-holding="${symbol}"]`);
    await wait(selected(symbol));
    assert.equal(await js('document.activeElement.dataset.holding'),symbol);
  }
  await click("#ov-chart-position",false);
  await wait('document.querySelector("#overview").hidden');
  assert.equal(charts.at(-1),p.positions.find(r=>r.symbol==="DIS.US").tvSymbol.toUpperCase());
  await goTop();
  await wait('!document.querySelector("#overview").hidden');
  assert.ok(await shown('[data-holding="DIS.US"]'));
  await click('#ov-jumps [aria-controls=ov-agenda]');
  assert.ok(await shown('#ov-agenda [data-agenda-action=record]'));
  await goTop();
  await js('document.querySelector("#agent-input").value="旧对话草稿"');
  await click("#ov-combined-ai");
  await wait('!document.querySelector("#ov-attachment").hidden && !document.querySelector("#agent-submit").disabled');
  assert.equal(turns.length,0);
  assert.doesNotMatch(await js('document.querySelector("#agent-input").value'), /旧对话草稿/);
  await click('[data-broker-scope=all]');
  assert.equal(await js('document.querySelector("#agent-submit").disabled'),true);
  await click('[data-broker-scope=ibkr]');
  await click("#agent-submit");
  await wait('document.querySelector(".ov-receipt") && document.querySelector(".ov-model").textContent.includes("xhigh")');
  assert.deepEqual(turns,["combined"]);
  assert.equal(await js('document.querySelector("#ov-status").hidden'),true);
  assert.equal(await js('document.querySelector(".ov-runtime").open'),false);
  await click('[data-broker-scope=longbridge]');
  assert.equal(await js('!!document.querySelector(".ov-receipt")'),true);
  await click("#ov-market-ai");
  await wait('!document.querySelector("#ov-attachment").hidden && !document.querySelector("#agent-submit").disabled');
  await click("#agent-submit");
  await wait('document.querySelector(".ov-receipt")?.textContent.includes("未附持仓")');
  assert.deepEqual(turns,["combined","market"]);
  await click('[data-broker-scope=ibkr]');
  await click('[data-holding="TSM.US"]');
  await click('#ov-agenda [data-agenda-action=record]');
  await wait('document.body.dataset.workspaceMode==="review" && document.querySelector("#research-create-symbol").value === "TSM.US"');
  assert.equal(modes.at(-1),"review");
  await js('document.querySelector("#research-create-view").value="合成判断 · 检查行业表现与个股走势是否一致"; document.querySelector("#research-create-date").value="2026-01-12"; document.querySelector("#research-create-form").requestSubmit()');
  await wait('document.querySelector("#research-detail").innerText.includes("当前判断 v1")');
  await click("#workspace-cockpit");
  await wait('!document.querySelector("#cockpit-grid").hidden && !!document.querySelector("#ov-agenda [data-agenda-action=observe]")');
  assert.equal(modes.at(-1),"overview");
  assert.equal(quoteLoads, 1);
  assert.equal(await js('!!document.querySelector("[data-agent-invalidation]")'),false);
  await click("#ov-portfolio-ai");
  await wait('!document.querySelector("#ov-attachment").hidden');
  await click('[data-broker-scope=all]');
  assert.equal(await js('document.querySelector("#agent-submit").disabled'),true);
  await click("#ov-attachment button");
  assert.equal(await js('document.querySelector("[data-scope=chat]").getAttribute("aria-checked")'),"true");
  await click('[data-broker-scope=ibkr]');
  assert.deepEqual(turns,["combined","market"]);
  // Verify the holdings-only wire, not just the preview.
  await click("#ov-portfolio-ai");
  await wait('!document.querySelector("#ov-attachment").hidden && !document.querySelector("#agent-submit").disabled');
  await click("#agent-submit");
  await wait('document.querySelector(".ov-model") && !document.querySelector(".ov-receipt")');
  assert.deepEqual(turns,["combined","market","holdings"]);
  await selectBroker("longbridge");
  assert.deepEqual(await holdings(),[]);
  const lbButton = "[data-refresh-broker=longbridge]";
  const lbStatus = 'document.querySelector("#broker-overview .broker-summary-row small").innerText';
  await click(lbButton);
  await wait(`${lbStatus}.includes("同步中") && ${q(lbButton)}.disabled`);
  await wait(`${lbStatus}.includes("同步失败") && !${q(lbButton)}.disabled`);
  assert.deepEqual(await holdings(),[]);
  failBalance = false;
  await click(lbButton);
  await wait(`${lbStatus}.includes("已同步") && !${q(lbButton)}.disabled`);
  assert.deepEqual(await holdings(),lbStocks.map(x=>x+".US"));
  await goTop();
  await wheel(-2000);
  await click('[data-holding="ORCL.US"]',false);
  await wait(selected("ORCL.US"));
  await capture("longbridge");
  await selectBroker("all");
  const combined = await holdings();
  assert.equal(combined.length,25);
  assert.equal(new Set(combined).size,combined.length);
  await goTop();
  await wheel(-2000);
  await click('[data-holding="DIS.US"]',false);
  await wait(selected("DIS.US"));
  await capture("combined");
  await selectBroker("ibkr");
  await goTop();

  // The dropdown chooses the next refresh. Never label old data with a new source.
  await provider("longbridge");
  assert.equal(await js(`${q("#ov-market-ai")}.disabled`),true);
  await refresh();
  await wait('document.querySelector(".ov-meta")?.innerText.includes("长桥") && document.querySelector(".ov-meta").innerText.includes("28/28")');
  assert.equal(await js(`${q("#ov-market-ai")}.disabled`),false);
  failQuote = true;
  await refresh();
  await wait('document.querySelector("#ov-tape").innerText.includes("仅保留上次报价")');
  assert.equal(await js(`${q("#ov-combined-ai")}.disabled`),true);
  failQuote = false;
  await provider("csv");
  await click("#ov-template");
  assert.equal(await js(`${q("#ov-csv")}.value`),marketOverviewCsvTemplate());
  const paste = async text => {
    await js(`${q("#ov-csv")}.value=${JSON.stringify("symbol,price,prevClose,asOf\n"+text)}`);
    await click("#ov-import button[type=submit]");
  };
  await paste("SPY.US,99,98,not-a-time");
  await wait('document.querySelector("#ov-status").innerText.includes("第 2 行")');
  await paste("SPY.US,99,98,"+new Date(quoteTime()).toISOString());
  await wait('document.querySelector(".ov-meta")?.innerText.includes("1/28") && !document.querySelector("#ov-market-ai").disabled');
  await click("#ov-market-ai");
  await wait('!document.querySelector("#ov-attachment").hidden');
  assert.match(await js(`${q("#ov-attachment")}.innerText`),/手动导入/);
  await provider("ibkr");
  interrupt = true;
  await refresh();
  await wait('document.querySelector("#ov-status").innerText.includes("连接已变化") && !document.querySelector("#ov-refresh").disabled');
  interrupt = false;
  await refresh();
  await wait('document.querySelector("#ov-attachment").innerText.includes("数据已变化") && document.querySelector("#agent-submit").disabled');
  await click("#ov-attachment button");
  assert.equal(turns.length,3);
  await resize(1440,940);
  await click("#toggle-portfolio");
  await click("#toggle-agent");
  await click('[data-group="all"]');
  await click(quoteCell("GLD.US"));
  assert.ok(await shown(chartButton("GLD.US")));
  await click("#toggle-portfolio");
  await click("#toggle-agent");
  assert.ok(await shown(chartButton("GLD.US")));
  await click("[data-close-detail]");
  await click('[data-group="focus"]');
  await goTop();
  assert.equal(network,0);
  assert.deepEqual(failures,[]);
  const report = { passed:true, source:"synthetic", layout, clicks, wheels, verifiedGroups, charts,
    accounts:{ibkr:stocks.length,longbridge:lbStocks.length,all:combined.length},lbRefreshes,
    quoteLoads,turns,network,interactive };
  console.log(JSON.stringify(report));
  if (evidence) fs.writeFileSync(path.join(evidence,"after.json"),JSON.stringify(report,null,2));
  if (interactive) { win.show(); win.focus(); }
  else { win.destroy(); electron.app.quit(); }
}).catch(error => { console.error(error.stack); electron.app.exit(1); });
