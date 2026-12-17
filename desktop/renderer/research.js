(() => {
  "use strict";

  const api = window.cockpit?.research;
  const panel = document.querySelector("#review-panel-research");
  if (!panel) return;
  const elements = {
    list: document.querySelector("#research-list"), detail: document.querySelector("#research-detail"),
    notice: document.querySelector("#research-notice"), refresh: document.querySelector("#research-refresh"),
    create: document.querySelector("#research-create-form"), symbol: document.querySelector("#research-create-symbol"),
    myView: document.querySelector("#research-create-view"), search: document.querySelector("#research-search"),
    archived: document.querySelector("#research-show-archived"), count: document.querySelector("#research-tab-count"),
    statusFilter: document.querySelector("#research-status-filter"), dueOnly: document.querySelector("#research-due-only"),
  };
  const FIELD_LABELS = {
    myView: "我目前的判断", marketBelief: "市场目前相信什么", expectationGap: "预期差在哪里",
    counterEvidence: "什么证据会推翻判断", nextTrigger: "下一个验证点 / 催化", horizon: "观察周期",
    invalidation: "失效条件", stage: "叙事阶段（不等于技术温度）", nextReviewAt: "下次检查日期",
  };
  const STAGES = ["unknown", "0", "1", "2", "3", "4P", "4E", "4F", "2R", "3R"];
  const STATUS_LABELS = { active: "跟踪中", watching: "观察中", archived: "已归档" };
  const OBSERVATION_LABELS = { pending: "待确认", confirmed: "支持判断", contradicted: "反证出现", inconclusive: "尚无结论" };
  const state = {
    snapshot: { theses: [], reviewCycles: [] }, selectedId: null, loaded: false, active: false,
    requestToken: 0, loading: false, pendingOpen: null, focus: null, selectionEpoch: 0,
    symbolFilter: "", broker: "", scopeSequence: -1, scopeEpoch: 0, prefilledSymbol: "",
    busy: new Set(), drafts: new Map(), auxiliaryDrafts: new Map(), proposalDrafts: new Map(),
  };

  elements.create.addEventListener("submit", createThesis);
  elements.symbol.addEventListener("input", () => { state.prefilledSymbol = ""; });
  elements.refresh.addEventListener("click", () => refreshSnapshot());
  elements.search.addEventListener("input", () => {
    state.symbolFilter = "";
    cancelPendingOpen();
    renderList();
  });
  window.addEventListener("cockpit:calendar-day-changed", () => {
    if (state.active) renderList();
  });
  elements.archived.addEventListener("change", renderList);
  elements.statusFilter.addEventListener("change", renderList);
  elements.dueOnly.addEventListener("change", renderList);
  window.addEventListener("cockpit:review-tab-changed", (event) => {
    const wasActive = state.active;
    state.active = event.detail?.tab === "research" && event.detail?.mode === "review";
    if (!state.active) {
      if (wasActive) {
        cancelPendingOpen();
        state.broker = "";
      }
      return;
    }
    if (!state.loaded && !state.loading) void refreshSnapshot();
    else if (!wasActive) renderList();
    focusTarget();
  });
  window.addEventListener("hashchange", () => {
    if (window.location.hash === "#/review/research" && !state.loaded && !state.loading) void refreshSnapshot();
  });
  window.addEventListener("cockpit:research-opened", async (event) => {
    if (!event.detail?.researchThesisId && event.detail?.focus !== "symbol") return;
    cancelPendingOpen();
    state.pendingOpen = event.detail;
    state.selectedId = null;
    state.symbolFilter = "";
    elements.search.value = ""; elements.statusFilter.value = "all"; elements.dueOnly.checked = false;
    elements.archived.checked = false;
    renderEmpty();
    window.location.hash = "#/review/research";
    // Hash routing owns the native workspace switch; do not duplicate it.
    await refreshSnapshot({ quiet: true });
  });
  window.cockpit?.onAgentResult?.((envelope) => {
    const id = envelope?.run?.context?.researchThesisId ?? envelope?.researchThesisId;
    if (!id || !state.snapshot.theses.some(item => item.id === id)) return;
    if (state.active || state.pendingOpen) void refreshSnapshot({ quiet: true });
    else state.loaded = false;
  });
  window.cockpit?.onReviewSnapshotUpdated?.(event => {
    if (!Number.isSafeInteger(event?.snapshotUpdateSequence)
      || event.snapshotUpdateSequence <= state.scopeSequence || !Object.hasOwn(event, "accountScopeId")) return;
    state.scopeSequence = event.snapshotUpdateSequence;
    if (event.accountScopeId === state.snapshot.accountScopeId) return;
    // Research is account-independent. Invalidate only the old account's
    // cycles and in-flight reads; unsaved research edits stay local.
    state.scopeEpoch++;
    state.requestToken++;
    state.loaded = state.loading = false;
    state.snapshot = { ...state.snapshot, accountScopeId: event.accountScopeId, reviewCycles: [] };
    if (state.selectedId) renderDetail();
    if (state.active || state.pendingOpen) void refreshSnapshot({ quiet: true });
  });
  window.addEventListener("cockpit:review-evidence-revisions", () => {
    if (!state.active && !state.pendingOpen) state.loaded = false;
  });
  if (window.location.hash === "#/review/research") void refreshSnapshot();

  function cancelPendingOpen() {
    state.selectionEpoch++;
    state.pendingOpen = state.focus = null;
  }

  function symbolKey(value) {
    return window.reviewAgenda?.symbolKey(value) ?? String(value ?? "").trim().toUpperCase();
  }

  function resolveOpen({ researchThesisId, symbol, broker, focus }) {
    state.pendingOpen = null;
    state.broker = broker ?? "";
    if (researchThesisId) {
      const target = state.snapshot.theses.find(item => item.id === researchThesisId);
      if (!target) { notify("研究记录当前不可用，请刷新核对。", "error"); return; }
      state.selectedId = target.id;
      elements.archived.checked = target.status === "archived";
      state.focus = focus ?? "top";
      return;
    }
    const clean = String(symbol ?? "").trim().toUpperCase();
    if (clean && !/^[A-Z0-9][A-Z0-9._:^=-]{0,39}$/.test(clean)) {
      notify("无法自动填写这个合约的标的代码。请核对交易所与标的后手工填写，或留空记录主题。", "error");
      state.focus = "create";
      return;
    }
    const key = symbolKey(clean);
    const matches = key ? state.snapshot.theses.filter(item => item.status !== "archived" && key === symbolKey(item.symbol)) : [];
    state.symbolFilter = key;
    elements.search.value = clean;
    // Protect the user's pending text, including a theme with no symbol.
    const existing = elements.symbol.value.trim().toUpperCase();
    const conflict = ((existing && existing !== state.prefilledSymbol) || elements.myView.value.trim() || document.querySelector("#research-create-date")?.value)
      && existing !== clean;
    if (!conflict && existing !== clean) elements.symbol.value = state.prefilledSymbol = clean;
    if (matches.length === 1) {
      state.selectedId = matches[0].id;
      state.focus = "observe";
    } else state.focus = matches.length ? "list" : "create";
    if (conflict) notify("新建区有其他未保存内容，已保留原标的与判断。请核对后再保存。", "error");
    else if (matches.length > 1) notify("有多条同标的研究。请从列表选择要回看的判断，或新记一条。");
    else if (!matches.length) notify("写下目前的判断，可同时约定下次检查日期。保存前不会创建记录。");
  }

  function focusTarget() {
    if (!state.active || !state.focus) return;
    const focus = state.focus;
    state.focus = null;
    if (focus === "observe" && selected()?.status !== "archived") return showObservation();
    if (focus === "proposal") {
      const card = elements.detail.querySelector(".research-proposal");
      if (card) {
        card.tabIndex = -1;
        card.focus();
        card.scrollIntoView?.({ block: "start" });
        return;
      }
    }
    if (focus === "list") elements.list.querySelector("button")?.focus();
    else if (focus === "create") elements.myView.focus();
    elements.detail.parentElement?.scrollTo?.(0, 0);
  }

  async function refreshSnapshot({ quiet = false } = {}) {
    const token = ++state.requestToken;
    state.loading = true;
    elements.refresh.disabled = true;
    panel.setAttribute("aria-busy", "true");
    try {
      if (typeof api?.snapshot !== "function") throw new Error("研究主线桥接尚未就绪，请使用包含本功能的应用版本。");
      const result = await api.snapshot();
      if (token !== state.requestToken) return false;
      const snapshot = normalizeSnapshot(result);
      adoptSnapshot(snapshot);
      state.loaded = true;
      const opening = state.pendingOpen;
      if (opening) resolveOpen(opening);
      if (state.selectedId && !state.snapshot.theses.some((item) => item.id === state.selectedId)) state.selectedId = null;
      renderList();
      // A late refresh (for example an AI result) must not close the
      // observation the user just opened, or interrupt typing in that record.
      const editor = !opening && state.active && elements.detail.querySelector("#research-observation-form");
      const expanded = editor?.closest?.("details")?.open;
      const focused = expanded && editor.contains(document.activeElement) ? document.activeElement : null;
      renderDetail();
      if (expanded) {
        const form = elements.detail.querySelector("#research-observation-form");
        if (form) {
          form.closest("details").open = true;
          const field = focused?.id && form.querySelector("#" + focused.id);
          if (field) {
            field.focus({ preventScroll: true });
            if (field.tagName === "TEXTAREA") field.setSelectionRange(focused.selectionStart, focused.selectionEnd, focused.selectionDirection);
          }
        }
      }
      focusTarget();
      if (!quiet && !opening) notify("已读取本机研究记录；保留尚未保存的编辑，不会自动调用行情或 Agent。");
      return true;
    } catch (error) {
      if (token !== state.requestToken) return false;
      notify(`${state.loaded ? "刷新失败，仍保留上次成功记录与未保存编辑。" : "研究记录读取失败。"}${error.message}`, "error");
      return false;
    } finally {
      if (token === state.requestToken) {
        elements.refresh.disabled = false;
        state.loading = false;
        panel.setAttribute("aria-busy", "false");
      }
    }
  }

  function normalizeSnapshot(result) {
    const source = result?.snapshot ?? result;
    if (!source || result?.ok === false || !Number.isInteger(source.revision) || !Array.isArray(source.theses) || !Array.isArray(source.reviewCycles)) throw new Error("研究记录返回格式不完整，未用空列表替代。");
    return { ...source, theses: source.theses, reviewCycles: source.reviewCycles };
  }

  function adoptSnapshot(snapshot, scopeEpoch = state.scopeEpoch) {
    if (Number.isInteger(state.snapshot.revision) && snapshot.revision < state.snapshot.revision) return false;
    state.snapshot = scopeEpoch === state.scopeEpoch ? snapshot : {
      ...snapshot, accountScopeId: state.snapshot.accountScopeId, reviewCycles: state.snapshot.reviewCycles,
    };
    return true;
  }

  async function createThesis(event) {
    event.preventDefault();
    if (state.busy.has("create")) return;
    const myView = elements.myView.value.trim();
    if (!myView) { notify("先写一句你目前的判断即可。", "error"); elements.myView.focus(); return; }
    const symbol = elements.symbol.value.trim().toUpperCase();
    const schedule = document.querySelector("#research-create-date");
    const date = schedule?.value ?? "";
    cancelPendingOpen();
    const epoch = state.selectionEpoch;
    const scopeEpoch = state.scopeEpoch;
    state.busy.add("create");
    const submit = elements.create.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const result = await api.create({ symbol: symbol || null, myView, ...(date ? { nextReviewAt: dateIso(date) } : {}) });
      const id = result?.thesis?.id;
      const snapshot = normalizeSnapshot(result);
      if (!id) throw new Error("保存响应缺少研究标识，请刷新核对后再重试。");
      adoptSnapshot(snapshot, scopeEpoch);
      if (scopeEpoch === state.scopeEpoch) state.loaded = true;
      window.dispatchEvent(new CustomEvent("cockpit:research-saved", { detail: { id } }));
      if (epoch === state.selectionEpoch) {
        state.selectedId = id;
        state.symbolFilter = "";
        elements.search.value = ""; elements.statusFilter.value = "all"; elements.dueOnly.checked = false;
        state.focus = "top";
      }
      // Do not clear new typing that arrived while this save was pending.
      if (elements.myView.value.trim() === myView && elements.symbol.value.trim().toUpperCase() === symbol
        && (schedule?.value ?? "") === date) {
        elements.create.reset();
        state.prefilledSymbol = "";
      }
      renderList();
      if (epoch === state.selectionEpoch) {
        renderDetail(); focusTarget();
        notify("判断已保存为 v1。可以直接开始研究，其余字段不必一次填满。", "success");
      }
    } catch (error) { notify(`未完成保存：${error.message}`, "error"); }
    finally { state.busy.delete("create"); submit.disabled = false; }
  }

  function renderList() {
    const query = elements.search.value.trim().toLowerCase();
    const visible = state.snapshot.theses.filter((item) => (elements.archived.checked || item.status !== "archived")
      && (elements.statusFilter.value === "all" || item.status === elements.statusFilter.value)
      && (!elements.dueOnly.checked || reviewDue(item))
      && (state.symbolFilter ? symbolKey(item.symbol) === state.symbolFilter
        : `${item.symbol ?? ""} ${item.name ?? ""} ${latest(item).fields?.myView ?? ""}`.toLowerCase().includes(query)));
    elements.count.textContent = String(state.snapshot.theses.filter((item) => item.status !== "archived").length);
    elements.list.replaceChildren();
    if (!visible.length) elements.list.append(node("p", "research-muted", state.loaded ? "暂无匹配研究。先记录一句判断。" : "打开研究主线后读取本机记录。"));
    for (const item of visible) {
      const button = node("button", "research-list-item");
      button.type = "button";
      button.setAttribute("aria-pressed", String(item.id === state.selectedId));
      button.append(node("strong", "", item.name || item.symbol || "未命名研究"),
        node("span", "", compact(latest(item).fields?.myView, 95) || "判断待补充"),
        node("small", "", `${item.symbol || "主题研究"} · ${STATUS_LABELS[item.status] || "未知状态"} · v${latest(item).version ?? "?"}${reviewDue(item) ? " · 待检查" : ""}${state.drafts.get(item.id)?.dirty ? " · 未保存" : ""}`));
      button.addEventListener("click", () => {
        cancelPendingOpen();
        state.selectedId = item.id;
        state.focus = "top";
        renderList(); renderDetail(); focusTarget();
      });
      elements.list.append(button);
    }
  }

  function renderDetail(savedObservation) {
    const item = selected();
    if (!item) return renderEmpty();
    elements.detail.replaceChildren();
    const version = latest(item);
    const heading = node("header", "research-detail-heading");
    const identity = node("div");
    const date = scheduledDay(version.fields.nextReviewAt);
    identity.append(node("span", "research-eyebrow", `${item.symbol || "主题研究"} · ${date ? (reviewDue(item) ? "待检查 " : "下次检查 ") + date : "未安排下次检查"}`),
      node("h2", "", item.name || "未命名研究"),
      node("p", "research-muted", `当前判断 v${version.version} · 保存于 ${formatTime(version.recordedAt)} · 记录修订 ${item.revision}`));
    heading.append(identity, node("span", "research-status", STATUS_LABELS[item.status] || "未知状态"));
    elements.detail.append(heading);
    const actions = node("div", "research-actions");
    if (item.status !== "archived") {
      const observe = action("回看与验证", showObservation, { disabled: state.busy.has(item.id) });
      observe.dataset.reviewObserve = "true";
      actions.append(observe);
    }
    actions.append(action("新对话研究并生成草案", () => prepareResearch(item), { primary: true, disabled: item.status === "archived" || state.busy.has(item.id) }));
    actions.append(action(item.status === "archived" ? "恢复跟踪" : "归档研究", () => mutate(item.id, "setStatus", { expectedRevision: item.revision, status: item.status === "archived" ? "active" : "archived" }), { disabled: state.busy.has(item.id) }));
    if (item.status !== "archived") actions.append(action(item.status === "watching" ? "转为跟踪中" : "转为观察中", () => mutate(item.id, "setStatus", { expectedRevision: item.revision, status: item.status === "watching" ? "active" : "watching" }), { disabled: state.busy.has(item.id) }));
    elements.detail.append(actions, node("p", "research-muted", "研究会创建新的持久对话并运行 Agent；外部工具是否可用以该对话核验结果为准。AI 更新只进入草案，不会覆盖判断或自动升级阶段。"));
    const draft = ensureDraft(item);
    renderJudgment(item, draft);
    renderProposals(item);
    renderEvidence(item);
    renderObservations(item);
    renderReviewLinks(item);
    renderVersions(item);
    if (savedObservation) {
      const card = elements.detail.querySelector(".research-observations");
      if (card) {
        // The global notice is above the fold. Confirm the write next to
        // the newly saved entry and leave the original version in reach.
        const receipt = node("p", "research-notice", savedObservation);
        receipt.dataset.tone = "success";
        receipt.tabIndex = -1;
        card.querySelector("h3").after(receipt);
        receipt.focus({ preventScroll: true });
        card.scrollIntoView({ block: "start" });
      }
    }
    if (state.busy.has(item.id)) for (const input of elements.detail.querySelectorAll("input,textarea,select")) input.disabled = true;
  }

  function renderEmpty() {
    const empty = node("div", "research-empty");
    empty.append(node("h2", "", "让研究有一条连续的主线"), node("p", "", "记录“我信什么”，跟踪市场预期、证据与反证，再关联交易复盘。选择左侧记录查看详情；未持仓的候选也可以研究。"));
    elements.detail.replaceChildren(empty);
  }

  function ensureDraft(item) {
    let draft = state.drafts.get(item.id);
    if (!draft || (!draft.dirty && draft.baseRevision !== item.revision)) {
      draft = { baseRevision: item.revision, fields: { ...latest(item).fields }, name: item.name, dirty: false };
      state.drafts.set(item.id, draft);
    }
    return draft;
  }

  function renderJudgment(item, draft) {
    const card = node("section", "research-card");
    card.append(node("h3", "", "我的判断 · 版本化保存"));
    const form = node("form");
    const grid = node("div", "research-form-grid");
    grid.append(inputField("研究标题", "text", draft.name, (value) => { draft.name = value; markDirty(draft); }, { maxLength: 160, wide: true }));
    for (const key of ["myView", "marketBelief", "expectationGap", "nextTrigger"]) grid.append(judgmentField(key, draft.fields[key], (value) => { draft.fields[key] = value; markDirty(draft); }));
    form.append(grid);
    const more = disclosure("反证、失效条件与检查日期（可逐步补充）");
    const secondary = node("div", "research-form-grid");
    for (const key of ["counterEvidence", "invalidation", "horizon", "stage", "nextReviewAt"]) secondary.append(judgmentField(key, draft.fields[key], (value) => { draft.fields[key] = value; markDirty(draft); }));
    more.append(secondary, node("p", "research-muted", "检查日期是待办记录，不会后台自动运行 Agent。阶段变化须由你确认；不能从一次涨跌自动推断。"));
    form.append(more);
    if (draft.baseRevision !== item.revision && draft.dirty) form.append(node("p", "research-conflict", "服务器已有新修订。你的未保存编辑仍保留；保存将按原修订校验，不会覆盖新记录。可先查看下方历史，或重新载入已保存内容。"));
    const buttons = node("div", "research-actions");
    const save = action("保存为新判断版本", null, { primary: true, disabled: item.status === "archived" || state.busy.has(item.id) });
    save.type = "submit";
    buttons.append(save, action("重新载入已保存内容", () => {
      if (draft.dirty && !window.confirm("丢弃这条研究尚未保存的判断编辑，载入最新已保存版本？")) return;
      state.drafts.delete(item.id); renderDetail(); renderList();
    }, { disabled: state.busy.has(item.id) }));
    form.append(buttons);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void mutate(item.id, "revise", { expectedRevision: draft.baseRevision, name: draft.name, ...draft.fields }, { clearDraft: draft });
    });
    card.append(form); elements.detail.append(card);
  }

  function markDirty(draft) { draft.dirty = true; renderList(); }

  function renderProposals(item) {
    const proposals = [...(item.proposals ?? [])].reverse();
    const pending = proposals.filter((proposal) => proposal.status === "pending");
    if (!proposals.length) return;
    const card = node("section", "research-card research-proposal");
    card.append(node("h3", "", `AI 更新草案 · ${pending.length} 条待确认`), node("p", "research-warning", "AI 对来源、财务与市场预期的整理仍需核验。采纳只创建新版本，不能倒填为事件前已知判断。"));
    for (const proposal of proposals) {
      const block = disclosure(`草案 · ${formatTime(proposal.recordedAt)} · ${proposal.status === "adopted" ? "已采纳" : proposal.status === "superseded" ? "已过期" : "待确认"}`, proposal.status === "pending");
      block.append(node("p", "research-muted", `基于判断 v${proposal.baseThesisVersion} / 记录修订 ${proposal.baseRevision}。当前判断 v${latest(item).version}。`));
      const questions = Array.isArray(proposal.openQuestions) ? proposal.openQuestions : [];
      if (questions.length) block.append(node("p", "research-warning", `仍待核验：${questions.join("；")}`));
      if (proposal.status !== "pending") {
        block.append(fieldCopies(proposal.fields)); card.append(block); continue;
      }
      const key = `${item.id}:${proposal.id}`;
      let draft = state.proposalDrafts.get(key);
      if (!draft) { draft = { fields: { ...proposal.fields }, selected: new Set(Object.keys(proposal.fields ?? {}).filter((field) => proposal.fields[field] != null && proposal.fields[field] !== "")), selectedEvidenceIndexes: new Set() }; state.proposalDrafts.set(key, draft); }
      const form = node("form");
      const grid = node("div", "research-form-grid");
      for (const field of Object.keys(proposal.fields ?? {}).filter((name) => FIELD_LABELS[name])) {
        const wrapper = node("div");
        const check = checkbox(`采纳：${FIELD_LABELS[field]}`, draft.selected.has(field), (checked) => checked ? draft.selected.add(field) : draft.selected.delete(field));
        wrapper.append(check.label, judgmentField(field, draft.fields[field], (value) => { draft.fields[field] = value; }));
        if (proposal.fields[field] == null || proposal.fields[field] === "") wrapper.append(node("p", "research-muted", "未建议更新；默认不采纳。如需手动补充，请编辑后勾选。"));
        grid.append(wrapper);
      }
      const confirmation = checkbox("我已核对勾选字段与来源，并确认保存为新判断版本。", false, () => {});
      const button = action("确认采纳勾选字段", null, { primary: true, disabled: item.status === "archived" || state.busy.has(item.id) }); button.type = "submit";
      form.append(grid);
      for (const [index, evidence] of (proposal.evidence ?? []).entries()) {
        form.append(evidenceRecord(evidence, "AI 建议来源 · 未独立核验"));
        form.append(checkbox("纳入证据账本（来源仍待核验）", draft.selectedEvidenceIndexes.has(index), (checked) => checked ? draft.selectedEvidenceIndexes.add(index) : draft.selectedEvidenceIndexes.delete(index)).label);
      }
      form.append(confirmation.label, button);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!confirmation.input.checked || draft.selected.size === 0) { notify("请勾选要采纳的字段，并确认已核对；未保存任何变更。", "error"); return; }
        const fields = Object.fromEntries([...draft.selected].map((field) => [field, draft.fields[field]]));
        void mutate(item.id, "acceptProposal", { expectedRevision: item.revision, proposalId: proposal.id, fields, selectedEvidenceIndexes: [...draft.selectedEvidenceIndexes].sort((a, b) => a - b), confirmed: true }, { clearProposal: key });
      });
      block.append(form); card.append(block);
    }
    elements.detail.append(card);
  }

  function renderEvidence(item) {
    const card = node("section", "research-card");
    card.append(node("h3", "", `证据与反证 · ${item.evidence?.length ?? 0}`), node("p", "research-muted", "保留发布时间、数字单位与分母。手动输入和 AI 建议不等于已核验事实；未知项留空，不将缺失当作零。"));
    for (const evidence of [...(item.evidence ?? [])].reverse()) card.append(evidenceRecord(evidence, evidence.provenance === "ai_accepted_unverified" ? "用户确认纳入 AI 来源 · 仍未独立核验" : evidence.provenance === "ai_suggested_unverified" ? "AI 建议来源 · 未独立核验" : "手动记录 · 来源未独立核验"));
    const add = disclosure("添加一条证据 / 反证");
    const draft = auxiliaryDraft(item, "evidence", { claim: "", stance: "context", kind: "fact", sourceTitle: "", url: "", publishedAt: "", value: "", unit: "", period: "", currency: "", denominator: "" });
    const form = node("form"), grid = node("div", "research-form-grid");
    grid.append(inputField("证据 / 反证内容", "textarea", draft.fields.claim, (value) => draft.fields.claim = value, { wide: true, required: true }));
    grid.append(selectField("作用", draft.fields.stance, [["context", "背景"], ["support", "支持判断"], ["counter", "反证"]], (value) => draft.fields.stance = value));
    grid.append(selectField("内容类型", draft.fields.kind, [["fact", "来源声称的事实（未核验）"], ["inference", "推断 / 解释"]], (value) => draft.fields.kind = value));
    grid.append(inputField("来源标题（可选）", "text", draft.fields.sourceTitle, (value) => draft.fields.sourceTitle = value));
    grid.append(inputField("来源链接（可选，https/http）", "url", draft.fields.url, (value) => draft.fields.url = value));
    grid.append(inputField("来源发布时间（可选）", "date", draft.fields.publishedAt, (value) => draft.fields.publishedAt = value));
    form.append(grid);
    const numeric = disclosure("数值口径（可选）：保留 0、单位、期间、币种与分母");
    const numberGrid = node("div", "research-form-grid");
    for (const [key, label] of [["value", "原始数值"], ["unit", "单位，如 % / 百万美元"], ["period", "所属期间，如 FY2026 Q2"], ["currency", "币种，如 USD"], ["denominator", "分母 / 比较口径"]]) numberGrid.append(inputField(label, key === "value" ? "number" : "text", draft.fields[key], (value) => draft.fields[key] = value));
    numeric.append(numberGrid); form.append(numeric);
    const submit = action("保存证据记录", null, { disabled: item.status === "archived" || state.busy.has(item.id) }); submit.type = "submit"; form.append(submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      try { void mutate(item.id, "addEvidence", { expectedRevision: draft.baseRevision, ...evidencePayload(draft.fields) }, { clearAuxiliary: `${item.id}:evidence` }); }
      catch (error) { notify(error.message, "error"); }
    });
    add.append(form); card.append(add); elements.detail.append(card);
  }

  function evidencePayload(fields) {
    const numericValue = fields.value === "" || fields.value == null ? null : Number(fields.value);
    if (numericValue !== null && !Number.isFinite(numericValue)) throw new Error("数值必须为有限数字；缺失请留空。未保存记录。");
    return {
      claim: fields.claim, stance: fields.stance, kind: fields.kind, sourceTitle: fields.sourceTitle || null,
      url: fields.url || null, publishedAt: dateIso(fields.publishedAt),
      numeric: numericValue === null ? null : { value: numericValue, unit: fields.unit || null, period: fields.period || null, currency: fields.currency?.trim().toUpperCase() || null, denominator: fields.denominator || null },
    };
  }

  function evidenceRecord(evidence, label) {
    const record = node("div", "research-record");
    record.append(node("strong", "", evidence.claim || "无证据说明"), node("small", "", `${label} · ${evidence.stance === "counter" ? "反证" : evidence.stance === "support" ? "支持" : "背景"} · ${evidence.kind === "inference" ? "推断" : "来源声称的事实"}`));
    if (evidence.sourceTitle) record.append(node("p", "", evidence.sourceTitle));
    const url = safeUrl(evidence.url);
    if (url) { const link = node("a", "", `查看来源：${new URL(url).hostname} ↗`); link.href = url; record.append(link); }
    record.append(node("small", "", `来源发布：${formatTime(evidence.publishedAt)} · 本机记录：${formatTime(evidence.recordedAt)}${evidence.thesisVersion ? ` · 判断 v${evidence.thesisVersion}` : ""}`));
    if (evidence.numeric && evidence.numeric.value != null) {
      const value = evidence.numeric;
      record.append(node("p", "", `原始数值 ${value.value} ${value.unit ?? ""} · 币种 ${value.currency ?? "未注明"} · 期间 ${value.period ?? "未注明"} · 分母 ${value.denominator ?? "未注明"}`));
    }
    return record;
  }

  function showObservation() {
    const form = elements.detail.querySelector("#research-observation-form");
    if (!form) return;
    form.closest("details").open = true;
    form.querySelector("textarea")?.focus({ preventScroll: true });
    form.closest("section").scrollIntoView?.({ block: "start" });
  }

  function renderObservations(item) {
    const version = latest(item);
    const card = node("section", "research-card research-observations");
    card.append(node("h3", "", `验证与观察 · ${item.observations?.length ?? 0}`));
    if (item.status !== "archived") {
      const key = `${item.id}:observation`;
      let draft = state.auxiliaryDrafts.get(key);
      if (!draft || !draft.dirty) {
        draft = { baseRevision: item.revision, version: version.version, fields: { status: "pending", note: "", plan: "keep", date: "" } };
        state.auxiliaryDrafts.set(key, draft);
      }
      const edit = (field, value) => { draft.fields[field] = value; draft.dirty = true; };
      const add = disclosure("记录一次观察", draft.dirty === true);
      const form = node("form"), grid = node("div", "research-form-grid");
      form.id = "research-observation-form";
      const context = node("div", "research-review-context");
      context.append(node("strong", "", `回看已保存的 v${version.version} · ${formatTime(version.recordedAt)}`));
      for (const [name, text] of [["判断", version.fields.myView], ["验证点", version.fields.nextTrigger], ["失效条件", version.fields.invalidation]]) {
        if (text) context.append(node("p", "", name + " · " + text));
      }
      const scheduled = scheduledDay(version.fields.nextReviewAt);
      context.append(node("span", "research-muted", (scheduled ? "原检查日期 " + scheduled : "尚未约定检查日期")
        + "。观察仅记录你的判断，不能证明成交、收益或规则有效。"));
      const status = selectField("本次观察", draft.fields.status, Object.entries(OBSERVATION_LABELS), value => edit("status", value));
      status.querySelector("select").id = "research-observation-status";
      const note = inputField("观察内容 / 感悟", "textarea", draft.fields.note, value => edit("note", value), { wide: true, required: true });
      note.querySelector("textarea").id = "research-observation-note";
      note.querySelector("textarea").placeholder = "发生了什么？哪条证据支持或推翻原判断？下次要验证什么？";
      const date = inputField("下次检查", "date", draft.fields.date, value => edit("date", value));
      const dateInput = date.querySelector("input");
      dateInput.id = "research-observation-date";
      date.className = "research-wide";
      function syncPlan() {
        date.hidden = draft.fields.plan !== "schedule";
        dateInput.required = !date.hidden;
      }
      const plan = selectField("检查安排", draft.fields.plan, [
        ["keep", "保持原安排"], ["complete", "本次结清，移除检查日期"], ["schedule", "安排下次检查"],
      ], value => { edit("plan", value); syncPlan(); });
      plan.querySelector("select").id = "research-observation-plan";
      syncPlan();
      grid.append(status, plan, date, note);
      form.append(context, grid, node("p", "research-muted", "观察对应上面的已保存版本。调整检查日期会另存一个版本，保留原判断和来源。"));
      const stale = draft.baseRevision !== item.revision;
      if (stale) {
        form.append(node("p", "research-warning", `填写观察后记录已更新。草稿基于 v${draft.version}，请核对当前版本和日期。`),
          action("已核对，按当前版本继续编辑", () => {
            draft.baseRevision = item.revision;
            draft.version = version.version;
            draft.fields.plan = "keep";
            draft.fields.date = "";
            renderDetail();
            showObservation();
          }, { disabled: state.busy.has(item.id) }));
      }
      const submit = action("保存观察", null, { primary: true, disabled: stale || state.busy.has(item.id) });
      submit.type = "submit";
      form.append(submit);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (stale || submit.disabled) return;
        if (state.drafts.get(item.id)?.dirty) {
          notify("请先保存或重新载入判断编辑，再对已保存的版本记录观察。观察草稿已保留。", "error");
          return;
        }
        const { status, note, plan, date } = draft.fields;
        const request = { expectedRevision: draft.baseRevision, status, note };
        if (plan === "schedule") {
          if (!date) { notify("请选择下次检查日期。", "error"); return; }
          request.nextReviewAt = dateIso(date);
        } else if (plan === "complete") request.nextReviewAt = null;
        const timing = plan === "schedule" ? "下次检查 " + date : plan === "complete" ? "已结清本次检查" : "保留原检查安排";
        void mutate(item.id, "addObservation", request, { clearAuxiliary: key, message: `已将观察记入 v${version.version}，${timing}。` });
      });
      add.append(form); card.append(add);
    }
    for (const observation of [...(item.observations ?? [])].reverse()) {
      const row = node("div", "research-record");
      row.append(node("strong", "", OBSERVATION_LABELS[observation.status] || "未知结果"), node("p", "", observation.note || ""), node("small", "", `${formatTime(observation.recordedAt)} · 判断 v${observation.thesisVersion ?? "?"}${observation.eventAt ? ` · 事件时间 ${formatTime(observation.eventAt)}` : ""}`));
      const original = item.versions.find(entry => entry.version === observation.thesisVersion);
      if (original) {
        const details = disclosure("对照当时的判断与验证点");
        details.append(fieldCopies(original.fields));
        row.append(details);
      }
      card.append(row);
    }
    elements.detail.append(card);
  }

  function renderReviewLinks(item) {
    const card = node("section", "research-card");
    card.append(node("h3", "", "关联真实交易与复盘"));
    if (state.broker === "ibkr") {
      card.append(node("p", "research-muted", "IBKR 历史订单尚未接入。可以先验证已保存的判断，观察不会被记为成交。"));
      elements.detail.append(card);
      return;
    }
    card.append(node("p", "research-muted", "仅列出当前长桥账户可访问的周期。关联锁定当时判断版本，事后关联不计作事前判断。"));
    const scope = state.snapshot.accountScopeId;
    for (const link of item.reviewLinks ?? []) {
      if (link.accountScopeId !== scope) continue;
      const cycle = state.snapshot.reviewCycles.find((row) => row.id === link.cycleId);
      const row = node("div", "research-record");
      row.append(node("strong", "", cycle?.title || "已关联周期（当前不可访问）"), node("small", "", `判断 v${link.thesisVersion ?? "?"} · 冻结上下文修订 ${link.contextSnapshot?.revision ?? "?"} · ${formatTime(link.linkedAt)} · 事后关联，不回填事前判断`));
      if (cycle) row.append(action("打开原复盘周期", () => window.dispatchEvent(new CustomEvent("cockpit:research-open-review", { detail: { cycleId: cycle.id, accountScopeId: scope } }))));
      card.append(row);
    }
    const add = disclosure("选择一个复盘周期进行关联");
    const form = node("form");
    const label = node("label", "", "当前长桥账户复盘周期"), select = node("select");
    const compatible = state.snapshot.reviewCycles.filter(cycle => !item.symbol || !cycle.symbols?.length
      || cycle.symbols.some(symbol => symbolKey(symbol) === symbolKey(item.symbol)));
    const blank = node("option", "", "选择周期，不自动按标的猜测"); blank.value = ""; select.append(blank);
    for (const cycle of compatible) { const option = node("option", "", `${cycle.title || cycle.id} · ${(cycle.symbols ?? []).join(", ") || "组合"} · ${formatDate(cycle.startAt)} — ${formatDate(cycle.endAt)}`); option.value = cycle.id; select.append(option); }
    label.append(select);
    const confirmation = checkbox("确认关联当前已保存判断版本；这不证明它是事件前判断。", false, () => {});
    const submit = action("确认关联", null, { disabled: item.status === "archived" || state.busy.has(item.id) || compatible.length === 0 }); submit.type = "submit";
    form.append(label, confirmation.label, submit);
    if (!compatible.length) form.append(node("p", "research-muted", "暂无匹配周期。可先到“复盘周期”选择真实长桥订单建立周期，再返回刷新。"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!select.value || !confirmation.input.checked) { notify("请选择周期并确认关联口径。", "error"); return; }
      void mutate(item.id, "linkReview", { expectedRevision: item.revision, cycleId: select.value, confirmed: true });
    });
    add.append(form); card.append(add); elements.detail.append(card);
  }

  function renderVersions(item) {
    const card = node("section", "research-card");
    card.append(node("h3", "", "判断历史 · 原版本不覆盖"), node("p", "research-muted", "这里显示实际保存时间与当时字段。事后补写和 AI 更新不能冒充事件前证据。"));
    for (const version of [...(item.versions ?? [])].reverse()) {
      const history = disclosure(`v${version.version} · ${formatTime(version.recordedAt)} · ${version.origin === "accepted_ai_proposal" ? "确认采纳 AI 草案" : "本人记录"}`);
      history.append(fieldCopies(version.fields)); card.append(history);
    }
    elements.detail.append(card);
  }

  function auxiliaryDraft(item, kind, initial) {
    const key = `${item.id}:${kind}`;
    if (!state.auxiliaryDrafts.has(key)) state.auxiliaryDrafts.set(key, { baseRevision: item.revision, fields: { ...initial } });
    // These actions append immutable records, not replacements. Re-rendering
    // shows the latest judgment before an explicit append against that revision.
    state.auxiliaryDrafts.get(key).baseRevision = item.revision;
    return state.auxiliaryDrafts.get(key);
  }

  async function mutate(id, method, payload, options = {}) {
    if (state.busy.has(id)) return false;
    if (method !== "acceptProposal" && selected()?.proposals?.some(proposal => proposal.status === "pending")
        && !window.confirm("这里还有待确认的 AI 草案。保存本次改动后，原草案会过期，仅供查看。继续保存？")) return false;
    state.busy.add(id);
    const scopeEpoch = state.scopeEpoch;
    const selectionEpoch = state.selectionEpoch;
    let savedObservation;
    // Preserve typing in other records and all pending forms; only this record is locked.
    if (state.selectedId === id) renderDetail();
    try {
      if (typeof api?.[method] !== "function") throw new Error("该研究操作桥接尚未就绪。");
      const result = await api[method]({ id, ...payload });
      const snapshot = normalizeSnapshot(result);
      adoptSnapshot(snapshot, scopeEpoch);
      if (scopeEpoch === state.scopeEpoch) state.loaded = true;
      window.dispatchEvent(new CustomEvent("cockpit:research-saved", { detail: { id } }));
      if (options.clearDraft && state.drafts.get(id) === options.clearDraft) state.drafts.delete(id);
      if (options.clearAuxiliary) state.auxiliaryDrafts.delete(options.clearAuxiliary);
      if (options.clearProposal) state.proposalDrafts.delete(options.clearProposal);
      if (method === "addObservation" && state.active && selectionEpoch === state.selectionEpoch) savedObservation = options.message;
      if (state.selectedId === id) notify(options.message || "已保存。原判断版本保留，未自动运行其他分析。", "success");
      return true;
    } catch (error) {
      notify(`未完成保存，草稿仍保留。${error.message} 如记录已更新，请先刷新核对修订；不会覆盖新版本。`, "error");
      return false;
    } finally {
      state.busy.delete(id);
      renderList();
      if (state.selectedId === id) renderDetail(savedObservation);
    }
  }

  function prepareResearch(item) {
    if (state.drafts.get(item.id)?.dirty) { notify("研究使用已保存判断；请先保存或重新载入本地编辑，再生成草案。", "error"); return; }
    window.dispatchEvent(new CustomEvent("cockpit:research-analysis-prepared", { detail: {
      researchThesisId: item.id, researchIntent: "update", name: item.name,
      task: `$analyze-market-narratives 跟进这条研究主线：${item.name}。区分我的判断与市场当前预期，核验基本面、估值/预期差、技术面和反证，标明数据日期与来源。方法不限于 EMA/Fib。保留数值单位、期间与分母，不把未知当作零。给出下一验证点及结构化更新草案；不要倒填历史判断，不自动升级阶段，不执行交易。`,
    } }));
    notify("已请求在新持久对话研究并生成草案；原判断不会自动改变。");
  }

  function judgmentField(key, value, onInput) {
    if (key === "stage") return selectField(FIELD_LABELS[key], value || "unknown", STAGES.map((stage) => [stage, stage === "unknown" ? "尚未判断" : `Stage ${stage}`]), onInput);
    if (key === "nextReviewAt") return inputField(FIELD_LABELS[key], "date", scheduledDay(value), (date) => onInput(dateIso(date)));
    return inputField(FIELD_LABELS[key], key === "horizon" ? "text" : "textarea", value ?? "", onInput);
  }

  function inputField(labelText, type, value, onInput, options = {}) {
    const label = node("label", options.wide ? "research-wide" : "", labelText);
    const input = node(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") input.type = type;
    else input.rows = 3;
    if (type === "number") input.step = "any";
    input.value = value == null ? "" : String(value);
    input.maxLength = options.maxLength ?? 5000;
    input.required = options.required === true;
    input.addEventListener("input", () => onInput(input.value));
    label.append(input); return label;
  }

  function selectField(labelText, value, choices, onChange) {
    const label = node("label", "", labelText), select = node("select");
    for (const [key, text] of choices) { const option = node("option", "", text); option.value = key; select.append(option); }
    select.value = value;
    select.addEventListener("change", () => onChange(select.value)); label.append(select); return label;
  }

  function checkbox(text, checked, onChange) {
    const label = node("label", "research-checkbox"), input = node("input");
    input.type = "checkbox"; input.checked = checked;
    input.addEventListener("change", () => onChange(input.checked)); label.append(input, node("span", "", text)); return { label, input };
  }

  function action(text, listener, { primary = false, disabled = false } = {}) {
    const button = node("button", `review-button ${primary ? "primary" : "secondary"}`, text);
    button.type = "button"; button.disabled = disabled;
    if (listener) button.addEventListener("click", listener); return button;
  }

  function disclosure(text, open = false) { const details = node("details", "research-disclosure"); details.open = open; details.append(node("summary", "", text)); return details; }
  function fieldCopies(fields = {}) { const list = node("dl", "research-field-copy"); for (const [key, label] of Object.entries(FIELD_LABELS)) if (fields[key] != null && fields[key] !== "") list.append(node("dt", "", label), node("dd", "", key === "nextReviewAt" ? scheduledDay(fields[key]) : fields[key])); return list; }
  function latest(item) { return item.versions?.at(-1) ?? { fields: {} }; }
  function selected() { return state.snapshot.theses.find((item) => item.id === state.selectedId) ?? null; }
  function scheduledDay(value) {
    return window.reviewAgenda?.scheduledDay(value) ?? String(value ?? "").slice(0, 10);
  }
  function reviewDue(item) {
    const day = scheduledDay(latest(item).fields?.nextReviewAt);
    return item.status !== "archived" && day && day <= (window.reviewAgenda?.dayKey() ?? new Date().toISOString().slice(0, 10));
  }
  function node(tag, className = "", text) { const result = document.createElement(tag); if (className) result.className = className; if (text != null) result.textContent = String(text); return result; }
  function compact(value, length) { const text = String(value ?? ""); return text.length > length ? `${text.slice(0, length)}…` : text; }
  function notify(text, tone = "info") { elements.notice.textContent = text; elements.notice.dataset.tone = tone; elements.notice.hidden = false; }
  function safeUrl(value) { try { const url = new URL(value); return ["https:", "http:"].includes(url.protocol) ? url.href : null; } catch { return null; } }
  function dateIso(value) { if (!value) return null; const date = new Date(`${value}T00:00:00.000Z`); if (!Number.isFinite(date.getTime())) throw new Error("日期格式无效。"); return date.toISOString(); }
  function formatTime(value) { if (!value) return "未知 / 未提供"; const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false }) : "日期不可用"; }
  function formatDate(value) { if (!value) return "未提供"; const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleDateString("zh-CN") : "日期不可用"; }
})();
