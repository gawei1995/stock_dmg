import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { ResearchThesisStore } from "../src/data/research-thesis-store.mjs";

const script = await readFile(new URL("../renderer/review-agenda.js", import.meta.url), "utf8");
const review = await readFile(new URL("../renderer/review.js", import.meta.url), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));

function storeFixture() {
  let saved, nextId = 0, clock = Date.parse("2026-12-01T00:00:00.000Z");
  const records = new ResearchThesisStore({
    now: () => new Date(clock += 1000),
    idFactory: () => "id-" + ++nextId,
    store: {
      get: async () => structuredClone(saved),
      set: async (_key, data, options) => { options.commitGuard(); saved = structuredClone(data); },
    },
  });
  return records;
}

test("a review closes or reschedules a date atomically while referencing the original user-approved version", async () => {
  const records = storeFixture();
  const first = await records.create({ symbol: "TEST.US", myView: "留意回款", stage: "1", nextReviewAt: "2026-12-02T00:00:00Z" });
  const proposed = await records.saveProposal(first.id, {
    expectedRevision: 1, sourceRunId: "r1", sourceThreadId: "t1", proposal: { fields: { nextTrigger: "下一份季报" } },
  });
  const approved = await records.acceptProposal(first.id, {
    expectedRevision: 2, proposalId: proposed.proposals[0].id, confirmed: true, fields: { nextTrigger: "下一份季报" },
  });
  const updated = await records.addObservation(first.id, {
    expectedRevision: 3, note: "没有足够信息", status: "inconclusive", nextReviewAt: "2027-01-29T00:00:00Z",
  });
  assert.equal(updated.revision, 5);
  assert.equal((await records.snapshot()).revision, 5);
  assert.equal(updated.observations[0].thesisVersion, 2);
  assert.deepEqual(updated.versions.slice(0, 2), approved.versions);
  const last = updated.versions.at(-1);
  assert.equal(last.fields.nextReviewAt, "2027-01-29T00:00:00.000Z");
  assert.equal(last.fields.stage, "1");
  assert.deepEqual(last.fieldOrigins.nextTrigger, approved.versions.at(-1).fieldOrigins.nextTrigger);
  assert.deepEqual(last.fieldOrigins.myView, first.versions[0].fieldOrigins.myView);
  assert.equal(last.fieldOrigins.nextReviewAt.recordedAt, updated.observations[0].recordedAt);
  const manual = await records.revise(first.id, { expectedRevision: 5, ...last.fields, myView: "有变化" });
  assert.deepEqual(manual.versions.at(-1).fieldOrigins.nextTrigger, last.fieldOrigins.nextTrigger);
  const closed = await records.addObservation(first.id, { expectedRevision: 6, note: "预期未兑现", status: "contradicted", nextReviewAt: null });
  assert.equal(closed.revision, 8);
  assert.equal(closed.versions.at(-1).fields.nextReviewAt, null);
  assert.equal(closed.observations[1].thesisVersion, 4);
  assert.equal(closed.versions.at(-1).version, 5);
  assert.deepEqual((await records.snapshot()).theses, [closed]);
});

test("a failed, stale or malformed plan never partially saves the observation or clears a calendar date", async () => {
  const records = storeFixture();
  const item = await records.create({ myView: "判断", nextReviewAt: "2026-12-02T00:00:00Z" });
  for (const nextReviewAt of [undefined, "", "2026-02-30T00:00:00Z", "bad"]) {
    await assert.rejects(records.addObservation(item.id, { expectedRevision: 1, note: "原计划必须保留", nextReviewAt }),
      { code: "research_timestamp_invalid" });
  }
  await assert.rejects(records.addObservation(item.id, { expectedRevision: 0, note: "迟到", nextReviewAt: null }),
    { code: "research_revision_conflict" });
  assert.deepEqual((await records.snapshot()).theses, [item]);
  const unchanged = await records.addObservation(item.id, { expectedRevision: 1, note: "保持原计划" });
  assert.deepEqual(unchanged.versions, item.versions);
});

class Element {
  children = [];
  dataset = {};
  listeners = {};
  own = "";
  constructor(tag) { this.tag = tag; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  get childElementCount() { return this.children.length; }
  get textContent() { return this.own + this.children.map(c => c.textContent).join(" "); }
  set textContent(value) { this.own = value; }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
  action(name) { return this.all().find(el => el.dataset.agendaAction === name); }
}

function fixture(snapshot) {
  let scopeChange, results;
  const events = [], handlers = {}, container = new Element("div");
  const window = {
    cockpit: { research: { snapshot }, onAgentResult(fn) { results = fn; }, onReviewSnapshotUpdated(fn) { scopeChange = fn; } },
    location: { hash: "" },
    addEventListener(name, fn) { handlers[name] = fn; },
    dispatchEvent(event) { events.push(event); handlers[event.type]?.(event); },
  };
  const document = { createElement: tag => new Element(tag), body: { dataset: { workspaceMode: "cockpit" } } };
  vm.runInNewContext(script, {
    window, document, Date, setTimeout() {}, clearTimeout() {},
    CustomEvent: class { constructor(type, { detail }) { this.type = type; this.detail = detail; } },
  });
  const mount = (symbol = "TEST.US", broker = "longbridge") => window.reviewAgenda.mount(container, { symbol, broker });
  return { mount, container, window, events, scopeChange, results, document };
}

function snapshot() {
  const thesis = {
    id: "id-1", status: "active", name: "<img onerror=alert()>", symbol: "TEST",
    versions: [{ version: 2, fields: { nextReviewAt: "2001-01-01T00:00:00Z", myView: "已保存判断" } }],
    reviewLinks: [{ cycleId: "c1", thesisVersion: 1, accountScopeId: "scope" }],
    proposals: [{ status: "pending" }], updatedAt: "2026-01-01T01:00:00Z",
  };
  return {
    accountScopeId: "scope", revision: 3, theses: [thesis, { ...thesis, id: "old", status: "archived", name: "不要显示" }],
    reviewCycles: [{ id: "c1", title: "原周期", symbols: ["TEST.US"] }],
  };
}

test("the overview reads lazily, coalesces mounts and exposes actionable local research without running a model", async () => {
  let calls = 0;
  const { container, mount, events, window } = fixture(async () => { calls++; return { snapshot: snapshot() }; });
  assert.equal(calls, 0);
  await Promise.all([mount(), mount()]);
  await mount();
  assert.equal(calls, 1);
  assert.match(container.textContent, /1 待检查 · 1 份草案待确认/);
  assert.match(container.textContent, /<img onerror=alert\(\)>/);
  assert.equal(container.all().some(el => el.tag === "img"), false);
  assert.doesNotMatch(container.textContent, /不要显示/);
  container.action("proposal").listeners.click();
  assert.equal(events.at(-1).detail.focus, "proposal");
  container.action("observe").listeners.click();
  assert.equal(events.at(-1).detail.researchThesisId, "id-1");
  container.action("cycle").listeners.click();
  assert.equal(events.at(-1).detail.accountScopeId, "scope");
  assert.equal(events.at(-1).detail.cycleId, "c1");
  assert.match(container.action("cycle").textContent, /v1/);
  await mount("TEST.US", "ibkr");
  assert.equal(calls, 1, "switching broker visibility reuses the local projection");
  assert.equal(container.action("cycle"), undefined);
  assert.doesNotMatch(container.textContent, /原周期|长桥/);
  assert.match(container.textContent, /IBKR 历史订单尚未接入/);
  container.action("record").listeners.click();
  assert.equal(events.at(-1).detail.symbol, "TEST.US");
  assert.equal(events.at(-1).detail.broker, "ibkr");
  assert.equal(window.location.hash, "");
});

test("the agenda respects date-only inputs and exchange aliases without equating different markets", () => {
  const { window } = fixture(() => {});
  const { scheduledDay, dayKey, symbolKey } = window.reviewAgenda;
  assert.equal(scheduledDay("2026-03-08T00:00:00.000Z"), "2026-03-08");
  const instant = "2026-03-08T23:40:00.000Z";
  assert.equal(scheduledDay(instant), dayKey(new Date(instant)));
  assert.equal(scheduledDay(null), "");
  assert.equal(symbolKey("nasdaq:TEST"), symbolKey("test.US"));
  assert.equal(symbolKey("HKEX:700"), symbolKey("00700.HK"));
  assert.notEqual(symbolKey("test"), symbolKey("TEST.HK"));
  assert.notEqual(symbolKey("TEST"), symbolKey("TEST_2027_C_100"));
});

test("unavailable records do not masquerade as a zero agenda; retry and stale account replies are bounded", async () => {
  const reads = [];
  const { mount, container, scopeChange, document, results } = fixture(() => new Promise(resolve => reads.push(resolve)));
  const first = mount();
  await flush();
  scopeChange({ snapshotUpdateSequence: 5, accountScopeId: "scope" });
  await flush();
  assert.equal(reads.length, 2);
  reads[1]({ ok: false, snapshot: snapshot() });
  await flush();
  reads[0](snapshot());
  await first;
  assert.match(container.textContent, /待办数量未知/);
  assert.doesNotMatch(container.textContent, /原周期|0 待检查/);
  container.action("retry").listeners.click();
  await flush();
  reads[2](snapshot());
  await flush();
  assert.match(container.textContent, /原周期/);
  scopeChange({ snapshotUpdateSequence: 4, accountScopeId: "ignored" });
  assert.match(container.textContent, /原周期/);
  document.body.dataset.workspaceMode = "review";
  results({ run: { context: { researchThesisId: "id-1" } } });
  await flush();
  assert.equal(reads.length, 3, "no overview fetch in the review workspace");
  assert.equal(container.textContent, "");
});

test("late or cross-account cycle navigation never selects another account's matching id", async () => {
  const body = review.slice(review.indexOf("  async function openLinkedCycle"), review.indexOf("  function applyRoute"));
  const selected = [], notices = [], reads = [];
  const context = {
    state: {
      cycleIntent: 0, workspaceRequestToken: 0, mode: "review", snapshotLoaded: true, accountScopeId: "scope",
      snapshot: { cycles: [{ id: "id", brokerLinks: { accountScopeId: "scope" } }] },
    },
    cycleId: item => item.id,
    selectCycle: id => selected.push(id),
    showNotice: text => notices.push(text),
    setWorkspace: async () => { context.state.workspaceRequestToken++; return new Promise(resolve => reads.push(resolve)); },
  };
  vm.runInNewContext(body, context);
  const ok = { cycleId: "id", accountScopeId: "scope" };
  const stale = context.openLinkedCycle(ok);
  context.state.cycleIntent++;
  reads.shift()(true); await stale;
  assert.deepEqual(selected, []);
  const wrong = context.openLinkedCycle({ ...ok, accountScopeId: "other" });
  reads.shift()(true); await wrong;
  assert.deepEqual(selected, []);
  assert.equal(notices.length, 1);
  const good = context.openLinkedCycle(ok);
  reads.shift()(true); await good;
  assert.deepEqual(selected, ["id"]);
});
