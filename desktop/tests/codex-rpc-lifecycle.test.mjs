import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { CodexAppServerRpc } from "../src/engine/codex-workspace.mjs";

function childFixture({ initializeError = false } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.requests = [];
  child.stdin.on("data", bytes => {
    for (const line of String(bytes).trim().split("\n")) {
      const request = JSON.parse(line);
      child.requests.push(request);
      if (request.method === "initialize") queueMicrotask(() => child.stdout.write(JSON.stringify({
        id: request.id,
        ...(initializeError ? { error: { code: -32602, message: "experimentalApi unsupported" } }
          : { result: { userAgent: "synthetic-codex" } }),
      }) + "\n"));
    }
  });
  return child;
}

test("failed initialization closes its reader, kills its child and rejects without a background runtime", async () => {
  const child = childFixture({ initializeError: true });
  const rpc = new CodexAppServerRpc({ codexPath: "/synthetic/codex", cwd: "/tmp", spawnImpl: () => child });
  await assert.rejects(rpc.start(), /experimental|实验/i);
  assert.equal(child.killed, true);
  assert.equal(rpc.reader, null);
  assert.equal(rpc.process, null);
  assert.equal(rpc.ready, false);
  assert.equal(rpc.pending.size, 0);
});

test("asynchronous stdin EPIPE rejects one outstanding turn without replaying it or escaping as an uncaught stream error", async () => {
  const child = childFixture();
  const exits = [];
  const rpc = new CodexAppServerRpc({ codexPath: "/synthetic/codex", cwd: "/tmp",
    spawnImpl: () => child, onExit: error => exits.push(error) });
  await rpc.start();
  const turn = rpc.request("turn/start", { threadId: "synthetic-thread" });
  const rejection = assert.rejects(turn, /broken pipe/);
  child.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  await rejection;
  assert.equal(rpc.ready, false);
  assert.equal(rpc.pending.size, 0);
  assert.equal(child.killed, true);
  assert.equal(exits.length, 1);
  child.emit("close", 1, null);
  assert.equal(exits.length, 1);
  assert.equal(child.requests.filter(x => x.method === "turn/start").length, 1);
});

test("late error/close events from an old child cannot poison a replacement connection", async () => {
  const children = [childFixture(), childFixture()];
  let next = 0;
  const rpc = new CodexAppServerRpc({ codexPath: "/synthetic/codex", cwd: "/tmp", spawnImpl: () => children[next++] });
  await rpc.start();
  rpc.dispose();
  await rpc.start();
  const pending = rpc.request("thread/read", { threadId: "new-thread" });
  children[0].stdin.emit("error", new Error("old pipe closed"));
  children[0].emit("close", 1, null);
  assert.equal(rpc.ready, true);
  assert.equal(rpc.pending.size, 1);
  const request = children[1].requests.at(-1);
  children[1].stdout.write(JSON.stringify({ id: request.id, result: { thread: { id: "new-thread" } } }) + "\n");
  assert.equal((await pending).thread.id, "new-thread");
  rpc.dispose();
});

test("valid JSON with an invalid RPC shape fails closed without throwing from the line handler", async () => {
  for (const line of ["null", "[]", "7", "not-json"]) {
    const child = childFixture();
    const rpc = new CodexAppServerRpc({ codexPath: "/synthetic/codex", cwd: "/tmp", spawnImpl: () => child });
    await rpc.start();
    const pending = rpc.request("thread/read");
    const rejection = assert.rejects(pending, { kind: "protocol" });
    child.stdout.write(line + "\n");
    await rejection;
    assert.equal(rpc.ready, false);
    assert.equal(child.killed, true);
  }
});
