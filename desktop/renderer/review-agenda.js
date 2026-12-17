(() => {
  "use strict";

  // This is a projection of local records. It never starts an analysis, syncs
  // the broker, selects orders or reads the heavy trade history intake.
  let data = null;
  let pending = null;
  let failed = false;
  let mounted = null;
  let generation = 0;
  let lastScopeSequence = -1;
  let midnightTimer;

  function dayKey(date = new Date()) {
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  }

  // Calendar inputs have always been encoded at midnight UTC. Interpret
  // these as the chosen calendar day, even west of UTC. A timed proposal
  // is an instant and displays on its local calendar day.
  function scheduledDay(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return "";
    const date = new Date(value);
    const iso = date.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : dayKey(date);
  }

  // Same comparison-only aliases as src/review/research-links.mjs.
  // Never rewrite the saved instrument or assume an option is its underlying.
  function symbolKey(value) {
    const raw = String(value ?? "").trim().toUpperCase();
    const us = raw.match(/^(NASDAQ|NYSE|AMEX):(.+)$/);
    if (us) return us[2] + ".US";
    const hk = raw.match(/^HKEX:(\d+)$/) ?? raw.match(/^(\d+)\.HK$/);
    if (hk) return Number(hk[1]) + ".HK";
    return /^[A-Z][A-Z0-9_-]*$/.test(raw) ? raw + ".US" : raw;
  }

  function project(result) {
    const source = result?.snapshot ?? result;
    if (!Number.isInteger(source?.revision) || !Array.isArray(source.theses)
        || !Array.isArray(source.reviewCycles) || result?.ok === false) throw new Error("研究记录不完整");
    const scope = source.accountScopeId;
    const cycles = scope ? source.reviewCycles.map(({ id, title, symbols, endAt, startAt }) =>
      ({ id, title, keys: (symbols ?? []).map(symbolKey), day: scheduledDay(endAt || startAt) })) : [];
    const cycleIds = new Set(cycles.map(cycle => cycle.id));
    const items = source.theses.filter(item => item.status !== "archived").map(item => {
      const version = item.versions.at(-1);
      const fields = version.fields;
      const link = scope && item.reviewLinks?.findLast(row => row.accountScopeId === scope && cycleIds.has(row.cycleId));
      return {
        id: item.id, key: symbolKey(item.symbol), symbol: item.symbol,
        title: item.name, version: version.version, day: scheduledDay(fields.nextReviewAt),
        next: String(fields.nextTrigger || fields.myView || "").slice(0, 120),
        updated: item.updatedAt, pending: item.proposals?.some(row => row.status === "pending"),
        cycleId: link?.cycleId, linkedVersion: link?.thesisVersion,
      };
    });
    return { scope, cycles, items };
  }

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function button(text, action, handler) {
    const el = node("button", "agenda-btn", text);
    el.type = "button";
    el.dataset.agendaAction = action;
    el.addEventListener("click", handler);
    return el;
  }

  function open(detail) {
    window.dispatchEvent(new CustomEvent("cockpit:research-opened", { detail }));
  }

  function openSymbol(symbol, broker) {
    open({ symbol: String(symbol ?? "").trim().toUpperCase(), broker, focus: "symbol" });
  }

  function cycleButton(label, cycleId, accountScopeId) {
    return button(label, "cycle", () => {
      window.dispatchEvent(new CustomEvent("cockpit:research-open-review", { detail: { cycleId, accountScopeId } }));
    });
  }

  function draw() {
    if (!mounted) return;
    const { container, symbol, broker } = mounted;
    const root = node("section", "review-agenda");
    const heading = node("header", "agenda-heading");
    heading.append(node("h3", "", "复盘待办"));
    const record = button(symbol ? "回看 / 记录 " + symbol : "记录判断", "record", () => openSymbol(symbol, broker));
    root.append(heading);
    if (!data) {
      heading.append(record);
      root.append(node("p", "agenda-hint", failed ? "未能读取本机研究。待办数量未知，可重新读取。" : "正在读取本机研究…"));
      if (failed) root.append(button("重新读取", "retry", () => { invalidate(); mount(container, { symbol, broker }); }));
      container.replaceChildren(root);
      return;
    }

    const today = dayKey();
    const key = symbolKey(symbol);
    const due = row => row.day && row.day <= today;
    const match = row => key && row.key === key;
    const priority = row => due(row) ? 0 : row.pending ? 1 : match(row) ? 2 : row.day ? 3 : 4;
    const order = [...data.items].sort((a, b) => priority(a) - priority(b)
      || (a.day || "9999").localeCompare(b.day || "9999")
      || String(b.updated).localeCompare(String(a.updated)));
    const dueCount = order.filter(due).length;
    const proposalCount = order.filter(item => item.pending).length;
    heading.append(node("span", dueCount ? "agenda-due" : "agenda-hint",
      `${dueCount} 待检查 · ${proposalCount} 份草案待确认`), record);
    if (!order.length) root.append(node("p", "agenda-hint", "暂无跟踪中的研究。先记下判断和下次检查日期，之后可对照原话追加观察。"));
    const list = node("div", "agenda-list");
    const entries = (rows) => rows.map(row => {
      const line = node("div", "agenda-row");
      const body = node("div", "agenda-text");
      const title = row.symbol && row.symbol !== row.title ? row.symbol + " · " + row.title : row.title;
      const timing = row.day === today ? "今天" : !row.day ? "未安排" : due(row) ? row.day + " 已到期" : row.day;
      body.append(node("span", due(row) ? "agenda-due" : "agenda-hint", timing),
        node("strong", "", (title || "主题研究") + " · v" + row.version));
      if (row.next) body.append(node("small", "", row.next));
      const actions = node("div", "agenda-actions");
      const navigate = focus => open({ researchThesisId: row.id, focus, broker });
      if (row.pending) actions.append(button("核对草案", "proposal", () => navigate("proposal")));
      if (row.cycleId && broker !== "ibkr") actions.append(cycleButton("长桥原周期 · v" + row.linkedVersion, row.cycleId, data.scope));
      actions.append(button("回看与验证", "observe", () => navigate("observe")));
      line.append(body, actions);
      return line;
    });
    list.append(...entries(order.slice(0, 3)));
    if (order.length > 3) {
      const more = node("details", "agenda-more");
      more.append(node("summary", "", `查看其余 ${order.length - 3} 条研究`));
      more.addEventListener("toggle", () => {
        if (more.open && more.childElementCount === 1) more.append(...entries(order.slice(3)));
      });
      list.append(more);
    }
    root.append(list);

    const footer = node("footer", "agenda-footer");
    if (broker === "ibkr") {
      footer.append(node("span", "agenda-hint", "IBKR 历史订单尚未接入。可复盘已保存的判断，观察不计作成交。"));
    } else {
      const recent = [...data.cycles].filter(row => !key || row.keys.includes(key))
        .sort((a, b) => b.day.localeCompare(a.day))[0];
      if (recent) {
        footer.append(node("span", "agenda-hint", `长桥 · ${recent.title}${recent.day ? " · " + recent.day : ""}`),
          cycleButton("继续复盘", recent.id, data.scope));
      } else {
        footer.append(node("span", "agenda-hint", key ? `长桥暂无与 ${symbol} 匹配的关联周期` : "长桥暂无可关联的复盘周期"));
      }
      footer.append(button("全部复盘周期", "cycles", () => { window.location.hash = "#/review/cycles"; }));
    }
    root.append(footer);
    container.replaceChildren(root);
    mounted.day = today;
  }

  function visible() {
    return mounted && mounted.container.isConnected !== false
      && !mounted.container.closest?.("[hidden]") && document.body?.dataset?.workspaceMode !== "review";
  }

  function invalidate() {
    generation++;
    data = pending = null;
    failed = false;
    mounted?.container.replaceChildren();
  }

  function mount(container, { symbol, broker } = {}) {
    if (!container) return;
    const clean = String(symbol ?? "").trim().toUpperCase();
    if (mounted?.container === container && mounted.symbol === clean && mounted.broker === broker
        && mounted.day === dayKey() && container.childElementCount) return pending;
    mounted = { container, symbol: clean, broker };
    draw();
    if (data || failed || pending) return pending;
    const token = generation;
    pending = Promise.resolve().then(() => window.cockpit.research.snapshot()).then(result => {
      if (token === generation) data = project(result);
    }).catch(() => {
      if (token === generation) failed = true;
    }).finally(() => {
      if (token !== generation) return;
      pending = null;
      draw();
    });
    return pending;
  }

  function changed() {
    invalidate();
    if (visible()) mount(mounted.container, mounted);
  }

  window.addEventListener("cockpit:research-saved", changed);
  window.addEventListener("cockpit:review-evidence-revisions", changed);
  window.cockpit?.onAgentResult?.(event => {
    if (event?.run?.context?.researchThesisId || event?.researchThesisId) changed();
  });
  window.cockpit?.onReviewSnapshotUpdated?.(event => {
    if (!Number.isSafeInteger(event?.snapshotUpdateSequence)
        || event.snapshotUpdateSequence <= lastScopeSequence || !Object.hasOwn(event, "accountScopeId")) return;
    lastScopeSequence = event.snapshotUpdateSequence;
    if (pending || (data && data.scope !== event.accountScopeId)) changed();
  });

  // Recompute dates locally at the day boundary; never poll for market data.
  function watchDay() {
    clearTimeout(midnightTimer);
    const day = new Date();
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
    midnightTimer = setTimeout(() => {
      if (visible() && data) draw();
      if (document.body?.dataset?.workspaceMode === "review") window.dispatchEvent(new CustomEvent("cockpit:calendar-day-changed"));
      watchDay();
    }, next - day + 100);
  }
  watchDay();
  window.reviewAgenda = Object.freeze({ mount, openSymbol, invalidate, scheduledDay, dayKey, symbolKey });
})();
