import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import test from "node:test";
import { OAuthLoopbackServer } from "../src/mcp/loopback-callback.mjs";

// A browser may preconnect without sending anything, or leave a request
// incomplete on a second socket. Keep both open until the server retires them.
async function callbackWithBrowserSockets(t) {
  const callback = new OAuthLoopbackServer({ port: 0, timeoutMs: 60_000 });
  await callback.start();
  callback.setExpectedState("synthetic-state");
  const server = callback.server;
  const peers = [];
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    await callback.close();
  });
  for (const partial of [false, true]) {
    const accepted = once(server, "connection");
    const peer = createConnection({ host: "127.0.0.1", port: callback.port });
    peers.push(peer);
    const [[socket]] = await Promise.all([accepted, once(peer, "connect")]);
    if (partial) {
      const received = once(socket, "data");
      peer.write("GET /oauth/callback HTTP/1.1\r\nHost: localhost\r\n");
      await received;
    }
  }
  return { callback, server };
}

test("callback shutdown preserves the success page and drains unfinished browser sockets", { timeout: 5000 }, async t => {
  const { callback, server } = await callbackWithBrowserSockets(t);
  const wrong = await fetch(`${callback.redirectUrl}?state=wrong&code=ignored`);
  assert.equal(wrong.status, 400);
  await wrong.text();
  const page = fetch(`${callback.redirectUrl}?state=synthetic-state&code=accepted`);
  assert.deepEqual(await callback.waitForCallback(), { code: "accepted", state: "synthetic-state" });
  const closing = callback.close();
  assert.equal(callback.close(), closing);
  const response = await page;
  assert.equal(response.status, 200);
  assert.match(await response.text(), /长桥授权完成[\s\S]*<\/html>/);
  await closing;
  assert.equal(server.listening, false);
});

test("an early callback denial can be observed after cleanup without an unhandled rejection", { timeout: 5000 }, async t => {
  const { callback } = await callbackWithBrowserSockets(t);
  const denied = await fetch(`${callback.redirectUrl}?state=synthetic-state&error=access_denied`);
  assert.equal(denied.status, 400);
  assert.match(await denied.text(), /authorization failed/);
  await callback.close();
  await assert.rejects(callback.waitForCallback(), /access_denied/);
});

test("an unattended timeout closes incomplete requests and retains the original reason", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { callback, server } = await callbackWithBrowserSockets(t);
  const closed = once(server, "close");
  t.mock.timers.tick(60_000);
  assert.equal(server.listening, false);
  t.mock.timers.tick(1_000);
  await closed;
  await assert.rejects(callback.waitForCallback(), /timed out/);
});
