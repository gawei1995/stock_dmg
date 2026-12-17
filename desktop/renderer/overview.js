// A view over the existing account selection, native chart and persistent
// conversation. No automatic quote requests or model turns are made here.
(() => {
  const service = api.overview;
  const panel = $("#overview");
  if (!service || !panel) return;

  const source = $("#ov-provider"), update = $("#ov-refresh"), status = $("#ov-status");
  const tape = $("#ov-tape"), exposure = $("#ov-exposure"), attachment = $("#ov-attachment");
  const marketAi = $("#ov-market-ai"), combinedAi = $("#ov-combined-ai");
  const preference = "trading-cockpit:center:v1";
  let open = false, panelEpoch = 0, loading = false, preparing = false;
  let snapshot = null, requestEpoch = 0, timer = null, template = "", filter = "focus", focused = "";
  let providerChosen = false, nextReview = false;
  const time = value => value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }) : "时间未知";
  const ticker = symbol => symbol.replace(/\.US$/, "");
  const valid = () => snapshot?.provider === source.value && snapshot.coverage.valid > 0 && !outdated(snapshot);
  const visible = () => open && !elements.cockpitGrid.hidden;
  const currentView = () => ensureSessionView(state.activeSessionId);
  function notice(message = "", error = false) {
    status.hidden = !message;
    status.classList.toggle("ov-warning", error);
    status.textContent = message;
    if (message && error && visible()) status.scrollIntoView({ block: "nearest" });
  }
  function outdated(receipt, now = Date.now()) {
    return !snapshot || snapshot.id !== receipt.id || !(Date.parse(receipt.expiresAt) > now);
  }

  async function switchPanel(show) {
    const token = ++panelEpoch;
    try {
      await service.setPanel(show);
      if (token !== panelEpoch) return false;
      open = show;
      panel.hidden = !open;
      elements.tvSurface.hidden = open;
      $(".chart-pane").classList.toggle("overview-open", open);
      $("#show-overview").setAttribute("aria-pressed", String(open));
      $("#show-chart").setAttribute("aria-pressed", String(!open));
      try { localStorage.setItem(preference, open ? "overview" : "tv"); } catch {}
      if (open) {
        accountChanged();
        if (!loading) void readLocal();
      } else queueTvBoundsSync();
      return true;
    } catch {
      setSystemMessage("切换盘面与图表失败，请重试。", "error");
      return false;
    }
  }

  function setSnapshot(value) {
    snapshot = value;
    clearTimeout(timer);
    const expiry = Date.parse(value?.expiresAt);
    if (Number.isFinite(expiry)) {
      // Only re-evaluate ages locally. This never contacts a broker.
      timer = setTimeout(() => { if (!loading) void readLocal(); }, Math.max(100, expiry - Date.now() + 25));
    }
    if (open) drawTape();
    updateActions();
    updateAgentSubmitState();
    refreshCurrentRunTrustUi();
  }
  async function readLocal() {
    const token = ++requestEpoch;
    try {
      const result = await service.read();
      if (token !== requestEpoch) return;
      template = result.template;
      setSnapshot(result.snapshot);
    } catch {
      if (token === requestEpoch) {
        setSnapshot(null);
        notice("盘面暂时不可用，请重新打开总览。", true);
      }
    }
  }
  async function load(importing) {
    if (loading || preparing) return;
    providerChosen = true;
    const token = ++requestEpoch;
    loading = true;
    notice(importing ? "正在检查格式与时间…" : "正在更新行情，持仓保持不变…");
    updateActions();
    updateAgentSubmitState();
    try {
      const result = importing ? await service.importCsv($("#ov-csv").value) : await service.refresh(source.value);
      if (requestEpoch !== token) return;
      setSnapshot(result);
      if (importing) $("#ov-import").hidden = true;
      notice();
    } catch (error) {
      if (requestEpoch !== token) return;
      notice(importing ? String(error.message).split("Error: ").at(-1) : "行情更新失败，请检查来源与连接。", true);
      await readLocal();
    } finally {
      loading = false;
      updateActions();
      updateAgentSubmitState();
    }
  }
  function updateActions() {
    update.disabled = source.disabled = loading || preparing;
    $("#ov-import button[type=submit]").disabled = loading || preparing;
    marketAi.disabled = loading || preparing || !valid();
    combinedAi.disabled = marketAi.disabled || !state.portfolio?.snapshotKey;
    const portfolioAi = $("#ov-portfolio-ai");
    if (portfolioAi) portfolioAi.disabled = preparing || loading || !state.portfolio?.snapshotKey;
    const mismatch = snapshot?.fetchedAt && snapshot.provider !== source.value;
    $("#ov-scope-note").textContent = mismatch
      ? `当前仍显示${snapshot.source}，请先${source.value === "csv" ? "载入报价" : "更新盘面"}。`
      : valid() ? `附全盘 ${snapshot.coverage.valid} 项可比行情，预览后发送` : "有可比行情后可分析盘面";
    combinedAi.textContent = state.portfolio ? `结合${brokerName(state.brokerScope)}持仓分析` : "结合持仓分析";
    combinedAi.title = !state.portfolio ? "先选择有持仓快照的账户" : "附上所选账户的整体持仓快照，点击发送才交给 AI";
  }
  function chooseProvider() {
    $("#ov-import").hidden = source.value !== "csv";
    update.textContent = source.value === "csv" ? "粘贴行情" : "更新盘面";
    updateActions();
  }
  function drawTape() {
    if (!snapshot) { tape.replaceChildren(); return; }
    const { coverage: c, groups, message, source: origin, status: quality } = snapshot;
    const all = groups.flatMap(group => group.rows);
    const previous = tape.contains(document.activeElement) ? document.activeElement : null;
    const groupsById = [["focus","重点"],...groups.map(g => [g.id,g.label]),["all","全部"]];
    const tiles = filter === "focus"
      ? ["SPY","QQQ","IWM","RSP","ACWI","MCHI","EWJ","VGK","TLT","HYG","GLD","USO"]
          .map(code => all.find(row => row.symbol === code + ".US")).filter(Boolean)
      : groups.find(group => group.id === filter)?.rows ?? all;
    const comparable = tiles.filter(row => row.status === "valid").sort((a,b) => b.changePct - a.changePct);
    const up = comparable.filter(row => row.changePct > 0).length;
    const down = comparable.filter(row => row.changePct < 0).length;
    const limits = [c.delayed && `${c.delayed} 延时`, c.stale && `${c.stale} 过期`,
      c.invalid && `${c.invalid} 异常`, c.missing && `${c.missing} 缺失`].filter(Boolean).join(" · ");
    const summary = comparable.length > 1 && comparable[0].changePct !== comparable.at(-1).changePct
      ? `<div class="ov-ends">${[comparable[0], comparable.at(-1)].map((row,i) => `<button type="button" data-quote="${esc(row.symbol)}">${i ? "最弱" : "最强"} <b>${esc(ticker(row.symbol))}</b> <span class="${tone(row.changePct)}">${signedPercent(row.changePct)}</span></button>`).join("")}</div>` : "";
    const meta = snapshot.fetchedAt
      ? `<div class="ov-meta">${esc(origin)} · ${esc(snapshot.tradeDate)} 美东${snapshot.session === "regular" ? "常规盘" : "收盘附近"} · ${c.valid ? "最早报价 " + esc(time(snapshot.asOf)) : "读取 " + esc(time(snapshot.fetchedAt))}（本地） · 全盘 ${c.valid}/${c.total} 可比</div>`
      : `<div class="ov-empty">${esc(message)} 也可直接选择基金看图或记录判断。</div>`;
    tape.innerHTML = `${meta}
      <nav aria-label="盘面分组">${groupsById.map(([id,label]) => `<button type="button" data-group="${id}" aria-pressed="${id === filter}">${esc(label)}</button>`).join("")}</nav>
      <div class="ov-pulse"><div>本组 <b>${comparable.length}/${tiles.length}</b> 可比${comparable.length ? `<span class="positive">涨 ${up}</span><span>平 ${comparable.length-up-down}</span><span class="negative">跌 ${down}</span>` : ""}</div>${summary}</div>
      <div class="ov-tiles">${tiles.map(row => {
        const ok = row.status === "valid", direction = ok ? tone(row.changePct) : "";
        return `<button type="button" data-quote="${esc(row.symbol)}" aria-pressed="${focused === row.symbol}"
          class="${direction} ${ok && Math.abs(row.changePct) >= 1 ? "ov-strong" : ""}" title="${esc(row.reason || time(row.asOf))}">
          <span>${esc(row.label)}</span><strong>${ok ? signedPercent(row.changePct) : row.status === "stale" ? "过期" : "—"}</strong>
          <small>${esc(ticker(row.symbol))}${row.delayed ? " · 延时" : ""}</small></button>`;
      }).join("")}</div>
      ${snapshot.fetchedAt ? `<p class="${quality === "stale" || !c.valid ? "ov-warning" : ""}">全盘 · ${esc(limits ? limits + "。 " : "")}${esc(message)} 样本仅代表这些基金，报价可能延时。</p>` : ""}`;
    drawDetail(false);
    // Preserve the actual control across a local age check. A mover and
    // a tile can share the same symbol but have different keyboard positions.
    if (previous) {
      const region = previous.closest(".ov-ends") ? ".ov-ends" : previous.closest(".ov-tiles") ? ".ov-tiles" : "nav";
      const target = [...tape.querySelectorAll(region + " button")].find(el =>
        Object.keys(previous.dataset).some(key => el.dataset[key] === previous.dataset[key]));
      target?.focus({ preventScroll: true });
    }
  }

  function positionDetail(reveal) {
    const grid = tape.querySelector(".ov-tiles");
    const detail = grid?.querySelector(".ov-detail");
    if (!detail || !grid.clientWidth) return;
    const cells = [...grid.querySelectorAll("[data-quote]")];
    const index = cells.findIndex(cell => cell.dataset.quote === focused);
    if (index < 0) return;
    const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
    const last = cells[Math.min(cells.length, (Math.floor(index / columns) + 1) * columns) - 1];
    if (last.nextElementSibling !== detail) last.after(detail);
    if (reveal) {
      cells[index].scrollIntoView({ block: "nearest" });
      detail.scrollIntoView({ block: "nearest" });
    }
  }

  function drawDetail(reveal) {
    const grid = tape.querySelector(".ov-tiles");
    grid.querySelector(".ov-detail")?.remove();
    const active = snapshot.groups.flatMap(g => g.rows).find(row => row.symbol === focused);
    for (const button of tape.querySelectorAll("[data-quote]")) {
      button.setAttribute("aria-pressed", String(button.dataset.quote === focused));
    }
    if (!active) return;
    const prices = active.price == null ? "" :
      `${price(active.price)} / 前收 ${price(active.prevClose)} · ${esc(time(active.asOf))} ${active.delayed ? "延时" : ""}`;
    grid.insertAdjacentHTML("beforeend", `<div class="ov-detail" role="region" aria-label="${esc(active.symbol)} 报价详情">
      <span><b>${esc(active.symbol)} · ${esc(active.label)}</b> ${prices} ${esc(active.reason)}</span>
      <button type="button" data-chart="${esc(active.symbol)}">看图</button>
      <button type="button" data-record="${esc(active.symbol)}">记录判断</button>
      <button type="button" data-close-detail aria-label="收起报价详情">×</button></div>`);
    positionDetail(reveal);
  }
  new ResizeObserver(() => positionDetail(false)).observe(tape);

  function checkAccountAge() {
    if (visible() && state.portfolio && exposure.dataset.age !== portfolioTrustSnapshot(state.portfolio).state) drawExposure();
  }
  function drawExposure() {
    const p = state.portfolio, positions = p?.positions ?? [];
    $("#ov-jumps [aria-controls=ov-exposure]").textContent = p ? `持仓 ${positions.length}` : "持仓";
    const heading = `<div class="ov-title"><h2>我的持仓</h2><span>${esc(brokerName(state.brokerScope))}${p ? ` · 共 ${positions.length} 项` : ""}</span></div>`;
    if (!p) {
      exposure.innerHTML = heading + '<p>当前范围没有账户快照。可在左栏连接券商，或先研究盘面、记录判断。</p>';
      return;
    }
    const trust = portfolioTrustSnapshot(p);
    exposure.dataset.age = trust.state;
    const missing = p.missingBrokers ?? [];
    const problems = [];
    if (trust.state !== "fresh") problems.push(trust.state === "cached" ? "上次缓存" : "账户快照待更新");
    if (missing.length) problems.push("缺少" + missing.map(brokerName).join("、"));
    if (p.dataQuality?.valuationComplete !== true) problems.push("估值不完整");
    const valued = positions.filter(r => Number.isFinite(r.grossMarketValueBase));
    const ranked = [...positions].sort((a,b) => (b.grossMarketValueBase ?? -1) - (a.grossMarketValueBase ?? -1));
    const selected = selectedPosition();
    const previous = exposure.contains(document.activeElement) ? document.activeElement : null;
    const gross = valued.reduce((sum, row) => sum + row.grossMarketValueBase, 0);
    const known = valued.length === positions.length && !missing.length && p.dataQuality?.valuationComplete === true;
    const ratio = known && p.account?.netAssets > 0 ? gross / p.account.netAssets * 100 : null;
    const top = known && gross > 0 ? ranked.slice(0,3).reduce((sum,row) => sum + row.grossMarketValueBase,0) / gross * 100 : null;
    const trustLabel = [time(p.syncedAt), ...problems].join(" · ");
    const metrics = [["已估值", `${valued.length}/${positions.length}`],["毛市值 / 净资产", percent(ratio)],
      ["前三占毛市值", percent(top)],["现金 / 净资产", percent(missing.length ? null : p.totals?.cashRatio)]];
    exposure.innerHTML = heading + `<p class="${problems.length ? "ov-warning" : ""}">${esc(trustLabel)}</p>
      <div class="ov-metrics">${metrics.map(([label,value]) => `<div><span>${label}</span><b>${value}</b></div>`).join("")}</div>
      <div class="ov-holding-head">
        <div class="ov-tools">
          <button type="button" id="ov-portfolio-ai" ${preparing || loading || !p.snapshotKey ? "disabled" : ""}>单独分析持仓</button>
          ${selected?.tvSymbol && selected.instrumentType !== "option" ? `<button type="button" id="ov-chart-position">${esc(selected.ticker || selected.symbol)} 看图</button>` : ""}
          ${selected ? `<button type="button" data-record="${esc(selected.symbol)}">记录判断</button>` : ""}
        </div>
        ${ranked.length ? `<div class="ov-columns"><span>全部 ${ranked.length} 项 · 选择持仓</span><span>毛市值 / USD ↓</span><span>占净资产</span></div>` : ""}
      </div>
      ${ranked.length ? ranked.map(row => `<button type="button" class="ov-row" data-holding="${esc(row.symbol)}" aria-pressed="${row === selected}">
        <span title="${esc(row.symbol)}"><b>${esc(row.ticker || row.symbol)}</b> ${esc(brokerName(row.broker))} · ${row.hasOffsettingLegs ? "多空" : row.quantity < 0 ? "空" : row.quantity > 0 ? "多" : "—"}</span>
        <span>${money(row.grossMarketValueBase)}</span>
        <span>${percent(row.weight)}</span></button>`).join("") : "<p>当前快照无持仓。</p>"}
      ${positions.some(row => row.instrumentType === "option") ? "<p>期权按权利金市值展示，不等同于标的敞口。</p>" : ""}`;
    if (previous) {
      const target = [...exposure.querySelectorAll("button")].find(el =>
        previous.id ? el.id === previous.id : el.dataset.holding === previous.dataset.holding && el.dataset.record === previous.dataset.record);
      target?.focus({ preventScroll: true });
    }
  }
  function accountChanged() {
    updateActions();
    if (!visible()) return;
    if (!providerChosen && state.brokers) {
      const { ibkr, longbridge } = state.brokers;
      const tws = ibkr?.config?.enabled && ibkr.config.transport === "tws";
      source.value = tws && (ibkr.state === "connected" || !longbridge?.connected) ? "ibkr" : "longbridge";
      chooseProvider();
    }
    drawExposure();
    window.reviewAgenda?.mount($("#ov-agenda"), { symbol: state.selectedSymbol, broker: state.brokerScope });
  }

  // New, unbound conversation. The snapshot pair is pinned when the user
  // asks for a draft, never silently widened on scope/account changes.
  async function prepare(scope, withMarket) {
    if (preparing || loading || (withMarket && !valid())) return;
    if (state.sessionsLoading || state.queuedChat) {
      notice("请等待当前对话准备完成，或先取消排队的问题。", true);
      return;
    }
    if (scope === "portfolio" && !state.portfolio) return;
    const reference = { scope, id: withMarket ? snapshot?.id : null, kind: withMarket ? "market" : "holdings",
      ...(scope === "portfolio" ? { accountKey: state.portfolio.snapshotKey, brokerScope: state.brokerScope } : {}) };
    const draft = scope === "chat"
      ? "哪些市场与行业在走强或背离？区分行情事实和可能解释，指出反证与下一次应该验证的信号。"
      : withMarket ? "结合盘面与当前持仓，找出最值得复查的风险集中和背离。按优先级列出标的、理由、反证和下一验证点，说明数据缺口。"
      : "检查当前持仓集中度、重复暴露与估值缺口，列出最值得复查的标的和验证条件。";
    preparing = true;
    updateActions();
    notice("正在准备独立对话…");
    if (state.layout.agentCollapsed) setPaneCollapsed("agent", false);
    try {
      const id = await createAgentSession();
      if (!id || state.activeSessionId !== id) { notice("新对话未就绪，请查看连接状态。", true); return; }
      if (!visible() || elements.agentInput.value || currentView().transcript.length || state.queuedChat
          || activeOperationForThread(id) || currentView().reviewContext || currentView().researchContext) {
        notice("已保留你当前的输入，未附加任何数据。");
        return;
      }
      if (scope === "portfolio" && (reference.brokerScope !== state.brokerScope || reference.accountKey !== state.portfolio?.snapshotKey)
        || withMarket && (reference.id !== snapshot?.id || !valid())) {
        notice("数据已变化，请核对后重新选择。", true);
        return;
      }
      setAnalysisScope(scope);
      currentView().overview = { reference, receipt: withMarket ? { id: snapshot.id, expiresAt: snapshot.expiresAt } : null,
        label: !withMarket ? "仅附持仓" : `${snapshot.source} · ${snapshot.coverage.valid} 项 · ${time(snapshot.asOf)}` };
      elements.agentInput.value = currentView().draft = draft;
      elements.agentInput.focus();
      notice();
    } finally {
      preparing = false;
      updateActions();
      updateAgentSubmitState();
    }
  }
  function canSend(value) {
    const ref = value.reference;
    return (!value.receipt || !loading && !outdated(value.receipt)) && state.analysisScope === ref.scope
      && (ref.scope === "chat" || ref.brokerScope === state.brokerScope && ref.accountKey === state.portfolio?.snapshotKey);
  }
  function updateAttachment(value) {
    attachment.hidden = !value;
    if (!value) return false;
    attachment.querySelector("button").setAttribute("aria-label", "移除本次附件并回到自由研究");
    const stale = !canSend(value);
    const account = value.reference.scope === "portfolio" ? brokerName(value.reference.brokerScope) + "持仓" : "不附持仓";
    attachment.querySelector("span").textContent = stale ? "数据已变化，请移除附件或重新选择。" :
      `仅本轮 · ${value.label} · ${account}${!state.codexAvailable ? " · 等待对话就绪" : ""}`;
    attachment.classList.toggle("ov-warning", stale);
    return stale || !state.codexAvailable;
  }
  function receipt(run) {
    const r = run.context.marketOverview;
    const rows = run.analysisContext?.marketOverview?.groups?.flatMap(g => g.rows) ?? [];
    return `<details class="ov-receipt"><summary>${esc(r.source)} · ${esc(r.tradeDate)} · ${r.coverage.valid}/${r.coverage.total} 项 · ${run.context.scope === "portfolio" ? esc(brokerName(run.context.brokerScope)) + "持仓" : "未附持仓"}</summary>
      <p>发送时的盘面 · 本地时间 · 较前收</p>${rows.map(r => `<div>${esc(r.symbol)} · ${price(r.price)} · ${signedPercent(r.changePct)} · ${esc(time(r.asOf))}${r.delayed ? " 延时" : ""} <button type="button" data-record="${esc(r.symbol)}">记录判断</button></div>`).join("")}</details>`;
  }

  $("#center-switch").hidden = false;
  $("#show-overview").onclick = () => {
    if (!open) return switchPanel(true);
    panel.scrollTop = 0;
    panel.focus({ preventScroll: true });
  };
  $("#ov-jumps").onclick = event => {
    const id = event.target.closest("button")?.getAttribute("aria-controls");
    if (!id) return;
    const section = document.getElementById(id);
    section.scrollIntoView({ block: "start" });
    section.focus({ preventScroll: true });
  };
  $("#show-chart").onclick = () => switchPanel(false);
  source.onchange = () => { providerChosen = true; chooseProvider(); notice(); };
  update.onclick = () => {
    if (source.value !== "csv") void load(false);
    else { $("#ov-import").hidden = false; $("#ov-csv").focus(); }
  };
  $("#ov-template").onclick = () => {
    if (!$("#ov-csv").value.trim() || window.confirm("用空白行情模板替换输入框中的内容？")) $("#ov-csv").value = template;
  };
  $("#ov-import").onsubmit = event => { event.preventDefault(); void load(true); };
  marketAi.onclick = () => prepare("chat", true);
  combinedAi.onclick = () => prepare("portfolio", true);
  attachment.querySelector("button").onclick = () => {
    currentView().overview = null;
    setAnalysisScope("chat");
    updateAgentSubmitState();
  };
  elements.agentThread.addEventListener("click", event => {
    const symbol = event.target.closest(".ov-receipt [data-record]")?.dataset.record;
    if (symbol) window.reviewAgenda?.openSymbol(symbol, state.brokerScope);
  });
  panel.addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button) return;
    const { group, quote, holding, record, chart } = button.dataset;
    if (group) {
      filter = group;
      focused = "";
      drawTape();
      tape.querySelector("nav [aria-pressed=true]").scrollIntoView({ block: "nearest" });
    } else if (quote) {
      focused = quote === focused ? "" : quote;
      drawDetail(true);
    } else if (button.hasAttribute("data-close-detail")) {
      closeDetail();
    } else if (holding) selectPosition(holding);
    else if (record) window.reviewAgenda?.openSymbol(record, state.brokerScope);
    else if (button.id === "ov-portfolio-ai") void prepare("portfolio", false);
    else if (button.id === "ov-chart-position") await syncSelectedToTv();
    else if (chart && await switchPanel(false)) {
      try { await api.tv.loadSymbol(ticker(chart)); }
      catch { setSystemMessage("TradingView 未能打开标的，请检查图表连接。", "warning"); }
    }
  });
  function closeDetail() {
    const anchor = tape.querySelector(".ov-tiles [data-quote][aria-pressed=true]");
    focused = "";
    drawDetail(false);
    anchor?.focus();
  }
  tape.addEventListener("keydown", event => {
    if (event.key === "Escape" && focused) {
      event.preventDefault();
      closeDetail();
    }
  });
  service.onReset(provider => {
    if (loading && provider && provider !== source.value) return;
    if (loading) notice("行情连接已变化，请检查来源后重新更新。", true);
    if (open || snapshot || loading) void readLocal();
  });
  new MutationObserver(() => {
    if (visible()) {
      if (nextReview) window.reviewAgenda?.invalidate();
      nextReview = false;
      accountChanged();
    } else nextReview = true;
  }).observe(elements.cockpitGrid, { attributes: true, attributeFilter: ["hidden"] });
  window.addEventListener("focus", () => { if (!loading && snapshot?.expiresAt && outdated(snapshot)) void readLocal(); });
  window.cockpitOverview = { accountChanged, checkAccountAge, outdated, updateAttachment, canSend, receipt, showChart: () => switchPanel(false) };
  let initial = "overview";
  try { initial = localStorage.getItem(preference) || initial; } catch {}
  if (initial === "overview") void switchPanel(true);
  else void readLocal();
})();
