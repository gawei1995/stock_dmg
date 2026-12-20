// User-facing availability is separate from the technical tool mode. A
// restricted thread with a verified independent boundary is ready to chat.
// Only an in-flight preparation may queue; a failed check is never readiness.
export function buildChatReadiness({ available = false, ready = false,
  readOnlyGuardReady = false, checking = false, diagnostic = null } = {}) {
  if (!available) return { state: "unavailable", canQueue: false,
    reasonCode: "runtime_missing", message: "请先安装并登录 Codex，再开始交流。" };
  if (checking) return { state: "preparing", canQueue: true,
    reasonCode: "preparing", message: "正在准备对话，准备好后自动发送。" };
  if (ready && readOnlyGuardReady) return { state: "ready", canQueue: false,
    reasonCode: null, message: "可以直接交流。" };
  if (diagnostic?.code === "runtime_unavailable") return { state: "unavailable", canQueue: false,
    reasonCode: diagnostic.code, message: "暂时连接不上，请在连接与工具中重新连接。" };
  if (!ready && (!diagnostic || ["idle", "checking"].includes(diagnostic.state))) {
    return { state: "unavailable", canQueue: false,
      reasonCode: "not_connected", message: "尚未连接，请在连接与工具中连接后发送。" };
  }
  return { state: "blocked", canQueue: false,
    reasonCode: diagnostic?.code ?? "verification_missing",
    message: "这条对话暂时无法发送，请在连接与工具中查看并重新检查。" };
}
