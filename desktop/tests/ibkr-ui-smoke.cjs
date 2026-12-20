// Isolated UI smoke test. Synthetic data only; never loads the real profile,
// real broker connectors, TradingView cookies, or the Codex harness.
const electron = require("electron");
if (process.type === "renderer") {
  const noop = () => {};
  electron.contextBridge.exposeInMainWorld("cockpit", {
    getInitialState: () => electron.ipcRenderer.invoke("fixture:initial"),
    getAgentCapabilities: async () => ({ skills: [], tools: [], apps: [] }),
    agentSessions: { list: async () => ({ sessions: [] }) },
    technicalRadar: { snapshot: async () => ({ radar: {} }) },
    brokers: { snapshot: () => electron.ipcRenderer.invoke("fixture:brokers"), refresh: async () => ({ ok: true, results: [], brokers: await electron.ipcRenderer.invoke("fixture:brokers") }) },
    workspace: { setMode: async () => ({ ok: true }) },
    onRequestTvBounds: noop, onStatus: noop, onPortfolio: noop,
    onBrokers: callback => electron.ipcRenderer.on("fixture:updated", (_event, brokers) => callback(brokers)),
    onAgentCapabilities: noop, onAgentStream: noop, onAgentResult: noop, onTechnicalRadar: noop, onTvState: noop,
    tv: { setBounds: noop }, openExternal: noop,
  });
} else {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-ibkr-ui-"));
  electron.app.setPath("userData", path.join(output, "profile"));
  electron.app.whenReady().then(async () => {
    const { normalizeIbkrPortfolio } = await import("../src/data/ibkr-portfolio.mjs");
    const { normalizePortfolio } = await import("../src/data/normalize.mjs");
    const { buildBrokerViews } = await import("../src/data/broker-portfolios.mjs");
    const now = Date.now();
    const ibkr = (extra = []) => normalizeIbkrPortfolio({ account: { id: "U1234567", currency: "USD" },
      summary: { netliquidation: { amount: 10000, currency: "USD" }, totalcashvalue: { amount: 5000, currency: "USD" } },
      ledger: { USD: { exchangerate: 1 } },
      positions: [
        { acctId: "U1234567", conid: 100, assetClass: "STK", ticker: "AAPL", isUS: true, currency: "USD", position: 10, mktPrice: 120, mktValue: 1200, avgCost: 100 },
        { acctId: "U1234567", conid: 200, assetClass: "OPT", ticker: "AAPL", contractDesc: "AAPL SEP 25 120 C", currency: "USD", position: 2, mktPrice: 2, mktValue: 400, avgCost: 250, multiplier: 100, expiry: "20260925", putOrCall: "C", strike: 120 },
        ...extra,
      ], quotes: [{ conid: 200, _updated: now, "6509": "DPB", "84": "2.00", "86": "2.20", "7308": ".5", "7309": ".02", "7310": "-.1", "7311": ".03", "7633": "35.2%", "7638": "1200" }], now: Date.now() });
    const longbridge = count => {
      const symbols = Array.from({ length: count }, (_, i) => i ? `LB${i}.US` : "AAPL.US");
      return normalizePortfolio({
        positions: [{ stock_info: symbols.map(symbol => ({ symbol, quantity: 1, cost_price: 90, currency: "USD", market: "US" })) }],
        balances: [{ currency: "USD", net_assets: 10000, total_cash: 5000, buy_power: 3000, cash_infos: [] }],
        quotes: symbols.map((symbol, i) => ({ symbol, last_done: 130 - i, prev_close: 110, timestamp: now })),
      });
    };
    const views = buildBrokerViews({ longbridge: longbridge(2), ibkr: ibkr(), ibkrEnabled: true });
    const brokers = { views, ibkr: { state: "connected", config: { transport: "tws", port: 7496, accountId: "U1234567", enabled: true }, accounts: [{ id: "U1234567", label: "模拟 IBKR · U***567" }] } };
    electron.ipcMain.handle("fixture:brokers", () => brokers);
    electron.ipcMain.handle("fixture:initial", () => ({ brokers, portfolio: views.longbridge, codex: { available: false }, longbridge: { connected: true }, storage: { encrypted: true } }));
    const win = new electron.BrowserWindow({ show: false, width: 1480, height: 940,
      webPreferences: { preload: __filename, sandbox: false, contextIsolation: true, nodeIntegration: false } });
    const wc = win.webContents;
    const errors = [];
    wc.on("console-message", event => { if (event.level === "error") errors.push(event.message); });
    wc.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_request, callback) => callback({ cancel: true }));
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    const js = code => wc.executeJavaScript(code);
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const waitFor = async condition => {
      for (let i = 0; i < 100; i++) {
        if (await js(condition)) return;
        await pause(30);
      }
      const state = await js(`(() => {
        const list = document.querySelector("#position-list");
        return { top: list.scrollTop, max: list.scrollHeight - list.clientHeight, rows: list.querySelectorAll("button").length,
          focus: document.activeElement.outerHTML.slice(0, 100), nextDisabled: document.querySelector("#position-next").disabled };
      })()`);
      fs.writeFileSync(path.join(output, "failed.png"), (await wc.capturePage()).toPNG());
      throw new Error(`Timeout waiting for ${condition} ${JSON.stringify({ state, output, errors })}`);
    };
    const point = async selector => js(`(() => {
      const target = document.querySelector(${JSON.stringify(selector)});
      const rect = target.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      if (target.disabled || !target.contains(document.elementFromPoint(x, y))) throw new Error("Cannot hit " + target.outerHTML.slice(0, 180));
      return { x, y };
    })()`);
    const click = async selector => {
      const pos = await point(selector);
      wc.sendInputEvent({ type: "mouseMove", ...pos });
      for (const type of ["mouseDown", "mouseUp"]) wc.sendInputEvent({ type, ...pos, button: "left", clickCount: 1 });
      await pause(45);
    };
    const key = keyCode => {
      wc.sendInputEvent({ type: "keyDown", keyCode });
      // sendInputEvent does not synthesize keypress. Chromium activates
      // a focused button on the carriage-return character.
      if (keyCode === "Return") wc.sendInputEvent({ type: "char", keyCode: "\r" });
      wc.sendInputEvent({ type: "keyUp", keyCode });
    };
    const wheel = async (selector, deltaY) => {
      // Chromium routes wheel input using the last composited hit map. Wait
      // for freshly published rows or a resized pane to reach that frame.
      await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      const pos = await point(selector);
      wc.sendInputEvent({ type: "mouseMove", ...pos });
      wc.sendInputEvent({ type: "mouseWheel", ...pos, deltaX: 0, deltaY, canScroll: true });
    };
    const rendererDirectory = process.argv[2] || path.join(__dirname, "../renderer");
    await win.loadFile(path.join(rendererDirectory, "index.html"));
    await new Promise((r) => setTimeout(r, 350));
    const check = () => win.webContents.executeJavaScript(`(() => {
      const r = (id) => { const el = document.querySelector(id); const rect = el.getBoundingClientRect(); return { width: rect.width, height: rect.height, scroll: el.scrollHeight, client: el.clientHeight }; };
      return { scope: document.querySelector('[data-broker-scope][aria-pressed="true"]').dataset.brokerScope,
        rows: document.querySelectorAll('.position-row').length, account: document.querySelector('#account-card').innerText,
        list: r('#position-list'), tv: r('#tv-surface'), pane: r('#portfolio-pane'),
        overflowX: document.documentElement.scrollWidth > window.innerWidth, message: document.querySelector('#system-message').innerText };
    })()`);
    let metrics = await check(); assert.equal(metrics.scope, "all"); assert.equal(metrics.rows, 3);
    assert.ok(metrics.account.includes("20,000")); assert.ok(metrics.tv.width >= 440); assert.equal(metrics.overflowX, false);
    await win.webContents.executeJavaScript(`document.querySelector('.tv-placeholder strong').textContent = 'UI 验证 · 模拟数据'; document.querySelector('.tv-placeholder p').textContent = '本次验证没有连接券商，也没有加载个人 TradingView。'`);
    await new Promise((r) => setTimeout(r, 200));
    fs.writeFileSync(path.join(output, "all-accounts.png"), (await win.webContents.capturePage()).toPNG());
    win.show(); win.focus(); await pause(150);
    await click('[data-broker-scope="ibkr"]');
    await wheel("#position-list", -600);
    await pause(300);
    await click('button[data-position="ibkr:200"] + details summary');
    await waitFor(`document.querySelector('details[data-position="ibkr:200"]').open`);
    await wheel("#position-list", -800);
    await pause(300);
    metrics = await check(); assert.equal(metrics.rows, 2); assert.ok(metrics.list.height > 70);
    const detail = await win.webContents.executeJavaScript(`document.querySelectorAll('.broker-position-details')[1].innerText`);
    assert.match(detail, /Delta/); assert.match(detail, /0.5000/); assert.match(detail, /延迟/);
    await new Promise((r) => setTimeout(r, 200));
    fs.writeFileSync(path.join(output, "ibkr-options.png"), (await win.webContents.capturePage()).toPNG());
    win.setSize(1280, 800);
    await new Promise((r) => setTimeout(r, 200));
    await click("#ibkr-setup summary");
    await waitFor('document.querySelector("#ibkr-setup").open');
    metrics = await check(); assert.ok(metrics.tv.width >= 440); assert.equal(metrics.overflowX, false);
    assert.ok(metrics.pane.scroll <= metrics.pane.client + 1, "settings must not clip the portfolio pane");
    await wheel(".ibkr-setup-body", -900);
    await pause(350);
    const setup = await win.webContents.executeJavaScript(`(() => {
      const body = document.querySelector('.ibkr-setup-body');
      const a = body.getBoundingClientRect(), b = document.querySelector('#ibkr-sync').getBoundingClientRect();
      return { reachable: b.top >= a.top && b.bottom <= a.bottom, certificateHidden: document.querySelector('#ibkr-trust').closest('label').getBoundingClientRect().height === 0 };
    })()`);
    assert.equal(setup.reachable, true, "save button must be reachable inside settings scroll area");
    assert.equal(setup.certificateHidden, true, "TWS never shows a TLS exception toggle");
    await new Promise((r) => setTimeout(r, 200));
    fs.writeFileSync(path.join(output, "compact-setup.png"), (await win.webContents.capturePage()).toPNG());
    await click("#ibkr-setup summary");
    win.setSize(1100, 760); await pause(180);
    await js(`document.querySelector("#portfolio-resizer").focus()`);
    for (let i = 0; i < 5; i++) key("Left");
    await waitFor(`document.querySelector("#portfolio-pane").offsetWidth === 220`);

    // Keep both the 8-position field case and a longer list with inline
    // details. Every scroll below is a wheel, key or a real button hit.
    const rows = Array.from({ length: 12 }, (_, i) => ({
      acctId: "U1234567", conid: 301 + i, assetClass: "STK", ticker: "X" + (i + 1), isUS: true,
      name: "Synthetic company with a long name that must not cover the price",
      currency: "USD", position: 1, mktPrice: 290 - i * 10, mktValue: 290 - i * 10, avgCost: 110,
    }));
    const publish = () => {
      brokers.views = buildBrokerViews({ longbridge: longbridge(8), ibkr: ibkr(rows), ibkrEnabled: true });
      wc.send("fixture:updated", brokers);
    };
    const list = 'document.querySelector("#position-list")';
    const top = `${list}.scrollTop`, bottom = `Math.abs(${list}.scrollHeight - ${list}.clientHeight - ${top}) <= 1`;
    const selected = 'document.querySelector(".position-row.selected[aria-pressed=true]")?.dataset.symbol';
    // Chromium can limit a single wheel movement to less than one screen.
    // Use repeated natural steps and require the actual edge, not a fixed delta.
    const wheelToEdge = async (down = true) => {
      const edge = down ? bottom : `${top} === 0`;
      for (let i = 0; i < 24 && !(await js(edge)); i++) {
        await wheel("#position-list", down ? -170 : 170);
        await pause(80);
      }
      await waitFor(edge);
    };
    publish();
    await waitFor(`document.querySelectorAll(".position-row").length === 14`);
    assert.ok(await js(`${list}.scrollWidth <= ${list}.clientWidth && ${list}.clientHeight >= 144`));
    assert.ok(await js(`[...document.querySelectorAll(".position-row")].every(row => row.querySelector(".position-id small").getBoundingClientRect().right <= row.querySelector(".position-price").getBoundingClientRect().left)`));
    await wheelToEdge(false); await waitFor('!document.querySelector("#position-next").disabled');
    await click("#position-next"); await waitFor(`${top} > 0 && !document.querySelector("#position-prev").disabled`);
    await click("#position-prev"); await waitFor(`${top} === 0`);
    await wheelToEdge();
    await click('[data-symbol="X12.US"]');
    await waitFor(`${selected} === "X12.US" && document.activeElement.dataset.symbol === "X12.US"`);
    const y = 'document.querySelector(".position-row.selected").getBoundingClientRect().top';
    const before = await js(y);
    fs.writeFileSync(path.join(output, "ibkr-14-last.png"), (await wc.capturePage()).toPNG());
    rows[11].mktPrice = rows[11].mktValue = 195;
    publish();
    await waitFor(`[...document.querySelectorAll(".position-row")].at(-1).dataset.symbol === "X11.US"`);
    assert.equal(await js("document.activeElement.dataset.symbol"), "X12.US");
    assert.ok(Math.abs(await js(y) - before) < 2, "a reordered snapshot should keep the focused holding in place");
    key("Home"); await waitFor(`document.activeElement.dataset.symbol === "AAPL.US" && ${top} === 0`);
    key("End"); await waitFor('document.activeElement.dataset.symbol === "X11.US"');
    key("Return"); await waitFor(`${selected} === "X11.US"`);
    await wheelToEdge();
    await click('details[data-position="ibkr:311"] summary');
    await waitFor(`document.querySelector('details[data-position="ibkr:311"]').open`);
    await wheelToEdge();
    await click('[data-refresh-broker="ibkr"]');
    await waitFor('document.querySelector("#system-message").innerText.includes("已更新")');
    assert.ok(await js(`document.querySelector('details[data-position="ibkr:311"]').open && ${bottom}`));
    await click("#position-search"); await wc.insertText("x12");
    await waitFor(`document.querySelector("#position-count").textContent === "1/14" && ${top} === 0`);
    await wc.insertText("9"); await waitFor('document.querySelector(".position-empty")?.innerText.includes("没有匹配")');
    key("Escape"); await waitFor('document.querySelectorAll(".position-row").length === 14');
    await click('[data-broker-scope="longbridge"]');
    await waitFor(`document.querySelectorAll(".position-row").length === 8 && ${top} === 0`);
    assert.ok(await js(`[...document.querySelectorAll("#account-card .metric-grid strong")].filter(el =>
      el.offsetWidth > 0 && el.scrollWidth <= el.clientWidth + 1).length >= 3`), "narrow Longbridge account values must not be clipped");
    await wheelToEdge();
    await click('[data-symbol="LB7.US"]'); await waitFor(`${selected} === "LB7.US"`);
    fs.writeFileSync(path.join(output, "longbridge-8-last.png"), (await wc.capturePage()).toPNG());
    await click('[data-broker-scope="all"]');
    await waitFor(`document.querySelectorAll(".position-row").length === 21 && ${top} === 0`);
    await wheelToEdge();
    await click('[data-symbol="LB7.US"]'); await waitFor(`${selected} === "LB7.US"`);
    assert.equal((await check()).overflowX, false);
    assert.deepEqual(errors, []);
    process.stdout.write(JSON.stringify({ output, metrics, sidebar: {
      width: 220, ibkrRows: 14, longbridgeRows: 8, combinedRows: 21, reorderedFocus: true, expandedRefresh: true,
      wheelReachedEnd: ["ibkr", "longbridge", "all"], searchAndClear: true, pagingAndKeyboard: true,
    } }) + "\n");
    win.destroy(); electron.app.quit();
  }).catch((error) => { process.stderr.write(`${error.stack}\n`); electron.app.exit(1); });
}
