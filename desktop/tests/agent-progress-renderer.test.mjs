import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../renderer/renderer.js", import.meta.url), "utf8");
const start = source.indexOf("function agentProgressText(");
const tail = source.slice(start);
const end = tail.slice(1).search(/\n(?:async )?function \w+\(/);
const context = vm.createContext({});
vm.runInContext(end < 0 ? tail : tail.slice(0, end + 1), context);

test("upstream reconnect counters and known preparation phases use plain-language progress", () => {
  for (const message of ["Reconnecting... 2/5", "Reconnecting... 4/5", "Reconnecting… 1/5"]) {
    assert.equal(context.agentProgressText(message), "连接短暂中断，正在恢复这次回复…");
  }
  assert.equal(context.agentProgressText("正在创建交易驾驶舱的持久 Codex 项目线程", { phase: "codex_thread_created" }), "正在准备本次交流…");
  assert.equal(context.agentProgressText("正在核对已安装券商工具的配置", { phase: "codex_read_only_preflight" }), "正在准备本次交流…");
  assert.equal(context.agentProgressText("正在汇总所选周期的订单证据", { phase: "review_evidence" }), "正在汇总所选周期的订单证据");
});

test("real failures and meaningful task details remain visible rather than becoming preparation", () => {
  for (const message of ["连接失败，请重新登录。", "Failed to start Codex runtime", "工具目录读取 timeout", "权限未通过，已拒绝启动。", "Response failed after Reconnecting... 4/5"]) {
    assert.equal(context.agentProgressText(message, { phase: "codex_starting" }), message);
  }
  assert.equal(context.agentProgressText("Reconnecting... 4/5", { failed: true }), "Reconnecting... 4/5");
  const handler = source.slice(source.indexOf("  api.onStatus("), source.indexOf("  api.onPortfolio("));
  assert.match(handler, /operation\.progress = agentProgressText/);
  assert.match(handler, /progress\.textContent = agentProgressText/);
  assert.match(handler, /agentRuntimeDetail\.textContent = `最近连接提示：\$\{rawMessage\}`/);
  assert.doesNotMatch(handler, /runAgent\(|startAgentOperation\(/);
});
