import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

test("reading capability state returns the current snapshot without preparing or restarting a runtime", async () => {
  const source = await readFile(new URL("../main.mjs", import.meta.url), "utf8");
  const start = source.indexOf('  ipcMain.handle("agent:capabilities",');
  const end = source.indexOf('  ipcMain.handle("agent:guard:recheck",', start);
  assert.ok(start > 0 && end > start);
  let handler;
  const snapshot = { chatReadiness: { state: "unavailable", canQueue: false } };
  vm.runInNewContext(source.slice(start, end), {
    ipcMain: { handle: (name, callback) => { assert.equal(name, "agent:capabilities"); handler = callback; } },
    assertTrustedSender() {}, assertTrustedRestoreIdle() {},
    codexAnalysis: { capabilities: () => snapshot, prepare: () => assert.fail("status read started a runtime") },
  });
  assert.equal(await handler({}), snapshot);
});
