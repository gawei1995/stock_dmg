import assert from "node:assert/strict";
import test from "node:test";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { DesktopOAuthProvider } from "../src/mcp/oauth-provider.mjs";
import { OAuthLoopbackServer } from "../src/mcp/loopback-callback.mjs";
import { LongbridgeClient, LongbridgeToolError, classifyLongbridgeError } from "../src/mcp/longbridge-client.mjs";

const endpoint = "https://mcp.longbridge.com/v2";
const currentIssuer = "https://mcp.longbridge.com";
const legacyIssuer = "https://openapi.longbridge.com";
const prefix = "synthetic-oauth";
const requiredTools = ["account_balance", "candlesticks", "exchange_rate", "quote", "stock_positions"].map(name => ({ name }));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function memoryStore(entries = {}) {
  const values = new Map(Object.entries(entries));
  return { values, persistent: true, get: async key => structuredClone(values.get(key)),
    set: async (key, value) => values.set(key, structuredClone(value)), delete: async key => values.delete(key) };
}
function providerFixture(entries = {}) {
  const store = memoryStore(Object.fromEntries(Object.entries(entries).map(([key, value]) => [`${prefix}:${key}`, value])));
  const opened = [];
  const provider = new DesktopOAuthProvider({ keyPrefix: prefix, store,
    redirectUrl: "http://127.0.0.1:54321/oauth/callback", onRedirect: async url => opened.push(url.toString()) });
  return { provider, store, opened };
}
// Fields observed in public, credential-free metadata on 2026-11-24, with the
// remaining OAuth schema fields supplied as synthetic protocol fixtures.
const resourceMetadata = { resource: endpoint, authorization_servers: [currentIssuer], scopes_supported: ["4", "6", "10"] };
const authorizationMetadata = { issuer: currentIssuer,
  authorization_endpoint: `${currentIssuer}/oauth2/authorize`, token_endpoint: `${currentIssuer}/oauth2/token`,
  registration_endpoint: `${legacyIssuer}/oauth2/register`, scopes_supported: ["4", "6", "10", "11"],
  response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
  token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"] };
const discoveryState = { authorizationServerUrl: currentIssuer, resourceMetadata, authorizationServerMetadata: authorizationMetadata };
function publicMetadataFetch(calls) {
  return async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === `${currentIssuer}/.well-known/oauth-protected-resource/v2`) return Response.json(resourceMetadata);
    if (url === `${currentIssuer}/.well-known/oauth-authorization-server`) return Response.json(authorizationMetadata);
    if (url === `${legacyIssuer}/oauth2/register`) return Response.json({ ...JSON.parse(init.body), client_id: "synthetic-new-client" });
    if (url === `${currentIssuer}/oauth2/token`) return Response.json({
      access_token: "synthetic-new-access", refresh_token: "synthetic-new-refresh", token_type: "Bearer", scope: "6 10",
    });
    throw new Error(`Unexpected synthetic request: ${url}`);
  };
}

test("OAuth accepts only exact current and legacy HTTPS authorization endpoints", async () => {
  const { provider, opened } = providerFixture();
  for (const issuer of [currentIssuer, legacyIssuer]) {
    await provider.redirectToAuthorization(new URL(`${issuer}/oauth2/authorize?scope=6%2010`));
    await provider.redirectToAuthorization(new URL(`${issuer}:443/oauth2/authorize?scope=10%206`));
  }
  assert.equal(opened.length, 4);
  const rejected = [
    "http://mcp.longbridge.com/oauth2/authorize", "https://mcp.longbridge.cn/oauth2/authorize",
    "https://openapi.longbridge.cn/oauth2/authorize", "https://mcp.longbridge.com.evil.example/oauth2/authorize",
    "https://other.longbridge.com/oauth2/authorize", "https://mcp.longbridge.com.:443/oauth2/authorize",
    "https://user:synthetic-secret@mcp.longbridge.com/oauth2/authorize", "https://user@mcp.longbridge.com/oauth2/authorize",
    "https://mcp.longbridge.com:8443/oauth2/authorize", "https://openapi.longbridge.com:444/oauth2/authorize",
    `${currentIssuer}/authorize`, `${currentIssuer}/oauth2/authorize/`, `${currentIssuer}/oauth2/authorize/other`,
    `${currentIssuer}/oauth2/%61uthorize`, `${currentIssuer}/oauth2/authorize;other`, `${currentIssuer}/oauth2/authorize#fragment`,
    `${legacyIssuer}/oauth2/token`, "https://foreign.example/oauth2/authorize",
  ];
  for (const candidate of rejected) {
    const url = new URL(candidate); url.searchParams.set("scope", "6 10"); url.searchParams.set("state", "synthetic-private-state");
    await assert.rejects(provider.redirectToAuthorization(url), error => {
      assert.equal(error.code, "LONGBRIDGE_OAUTH_ENDPOINT_REJECTED");
      assert.equal(error.message.includes("synthetic-private-state"), false);
      assert.equal(error.message.includes("synthetic-secret"), false);
      assert.deepEqual(classifyLongbridgeError(error), { kind: "security", code: null, retryable: false, reauth: false });
      return true;
    });
  }
  assert.equal(opened.length, 4);
});

test("OAuth still requires exactly one scope parameter containing only account.read and trade.read", async () => {
  const { provider, opened } = providerFixture();
  for (const issuer of [currentIssuer, legacyIssuer]) {
    for (const query of ["", "scope=6", "scope=6%2010%2011", "scope=4%206%2010", "scope=6%2010&scope=11", "scope=6%2010&scope=6%2010"]) {
      await assert.rejects(provider.redirectToAuthorization(new URL(`${issuer}/oauth2/authorize?${query}`)), { code: "LONGBRIDGE_OAUTH_SCOPE_REJECTED" });
    }
  }
  assert.deepEqual(opened, []);
});

test("MCP API endpoint cannot add userinfo, custom port, queries or another tool surface", () => {
  for (const candidate of [
    "not-a-url", `${currentIssuer}/`, `${currentIssuer}/v2/`, "https://mcp.longbridge.cn/v2",
    "http://mcp.longbridge.com/v2", "https://user:secret@mcp.longbridge.com/v2",
    "https://mcp.longbridge.com:8443/v2", `${endpoint}?scope=11`, `${endpoint}#fragment`,
  ]) {
    assert.throws(() => new LongbridgeClient({ endpoint: candidate, store: memoryStore(), openExternal: async () => {} }), { code: "LONGBRIDGE_MCP_ENDPOINT_REJECTED" });
  }
  const broker = new LongbridgeClient({ endpoint: "https://mcp.longbridge.com:443/v2", store: memoryStore(), openExternal: async () => {} });
  assert.equal(broker.endpoint, endpoint);
});

test("actual SDK discovers the current issuer, registers at legacy DCR, and exchanges only the synthetic 6 10 authorization", async () => {
  const { provider, opened } = providerFixture();
  const calls = [], fetchFn = publicMetadataFetch(calls);
  assert.equal(await auth(provider, { serverUrl: endpoint, scope: "6 10", fetchFn }), "REDIRECT");
  assert.deepEqual(calls.map(call => call.url), [
    `${currentIssuer}/.well-known/oauth-protected-resource/v2`,
    `${currentIssuer}/.well-known/oauth-authorization-server`, `${legacyIssuer}/oauth2/register`,
  ]);
  assert.equal(JSON.parse(calls[2].init.body).scope, "6 10");
  assert.equal(opened.length, 1);
  const authorizationUrl = new URL(opened[0]);
  assert.equal(`${authorizationUrl.origin}${authorizationUrl.pathname}`, `${currentIssuer}/oauth2/authorize`);
  assert.equal(authorizationUrl.searchParams.get("scope"), "6 10");
  assert.equal(authorizationUrl.searchParams.get("state"), provider.state());
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorizationUrl.searchParams.get("redirect_uri"), provider.redirectUrl);
  assert.equal((await provider.clientInformation()).issuer, currentIssuer);
  assert.equal(await auth(provider, { serverUrl: endpoint, authorizationCode: "synthetic-code", scope: "6 10", fetchFn }), "AUTHORIZED");
  assert.equal(calls.length, 4);
  assert.equal(calls[3].url, `${currentIssuer}/oauth2/token`);
  assert.equal(calls[3].init.redirect, "manual");
  const tokenRequest = new URLSearchParams(calls[3].init.body);
  assert.equal(tokenRequest.get("grant_type"), "authorization_code");
  assert.equal(tokenRequest.get("client_id"), "synthetic-new-client");
  assert.equal(tokenRequest.get("code"), "synthetic-code");
  assert.equal(tokenRequest.get("code_verifier"), await provider.codeVerifier());
  assert.equal((await provider.tokens()).issuer, currentIssuer);
});

test("an issuer move starts new authorization without forwarding or deleting the old issuer tokens", async () => {
  const oldTokens = { issuer: legacyIssuer, access_token: "synthetic-old-access", refresh_token: "synthetic-old-refresh", token_type: "Bearer" };
  const { provider, store, opened } = providerFixture({ discoveryState,
    clientInformation: { issuer: legacyIssuer, client_id: "synthetic-old-client", client_secret: "synthetic-old-secret" }, tokens: oldTokens });
  const calls = [];
  assert.equal(await auth(provider, { serverUrl: endpoint, scope: "6 10", fetchFn: publicMetadataFetch(calls) }), "REDIRECT");
  assert.deepEqual(calls.map(call => call.url), [`${legacyIssuer}/oauth2/register`]);
  const requests = JSON.stringify(calls);
  for (const secret of ["synthetic-old-access", "synthetic-old-refresh", "synthetic-old-secret"]) assert.equal(requests.includes(secret), false);
  assert.deepEqual(await store.get(`${prefix}:tokens`), oldTokens);
  assert.equal(new URL(opened[0]).origin, currentIssuer);
  assert.equal((await provider.clientInformation()).issuer, currentIssuer);
});

function brokerFixture(overrides = {}) {
  const callbacks = [], transports = [];
  const broker = new LongbridgeClient({ store: memoryStore(), openExternal: async () => {},
    authFn: async () => "AUTHORIZED",
    callbackFactory: () => {
      const callback = { closed: 0, redirectUrl: "http://127.0.0.1:54321/oauth/callback", start: async () => {}, setExpectedState() {}, async close() { this.closed++; } };
      callbacks.push(callback); return callback;
    },
    clientFactory: () => ({ connect: async () => {}, listTools: async () => ({ tools: requiredTools }) }),
    transportFactory: () => { const transport = { closed: 0, async close() { this.closed++; } }; transports.push(transport); return transport; },
    ...overrides,
  });
  return { broker, callbacks, transports };
}

test("noninteractive setup reports explicit authorization required and cannot open the browser", async () => {
  let opens = 0, connections = 0;
  const { broker, callbacks } = brokerFixture({ authFn: auth, fetchFn: publicMetadataFetch([]),
    openExternal: async () => { opens++; }, clientFactory: () => { connections++; return {}; } });
  await assert.rejects(broker.connect({ interactive: false }), error => {
    assert.equal(error.code, "LONGBRIDGE_AUTHORIZATION_REQUIRED");
    assert.deepEqual(classifyLongbridgeError(error), { kind: "auth", code: 401, retryable: false, reauth: true });
    return true;
  });
  assert.equal(opens, 0); assert.equal(connections, 0);
  assert.equal(callbacks[0].closed, 1); assert.equal(broker.authorizationCallbacks.size, 0);
});

test("a transport retained provider cannot open authorization against its already closed callback", async () => {
  let provider, opens = 0;
  const { broker, callbacks } = brokerFixture({ authFn: async value => { provider = value; return "AUTHORIZED"; }, openExternal: async () => { opens++; } });
  await broker.connect({ interactive: true });
  assert.equal(callbacks[0].closed, 1);
  await assert.rejects(provider.redirectToAuthorization(new URL(`${currentIssuer}/oauth2/authorize?scope=6%2010`)), { code: "LONGBRIDGE_AUTHORIZATION_REQUIRED" });
  assert.equal(opens, 0);
  await broker.disconnect();
});

test("callback startup failure is cleaned exactly once and cannot leak into authentication", async () => {
  let closes = 0, authCalls = 0;
  const { broker } = brokerFixture({ authFn: async () => { authCalls++; return "AUTHORIZED"; },
    callbackFactory: () => ({ start: async () => { throw new Error("synthetic bind failure"); }, close: async () => { closes++; } }) });
  await assert.rejects(broker.connect(), /synthetic bind failure/);
  assert.equal(closes, 1); assert.equal(authCalls, 0); assert.equal(broker.authorizationCallbacks.size, 0);
});

test("concurrent connect and query calls await the original tool catalog validation", async () => {
  const listing = deferred(), entered = deferred();
  let calls = 0, joined = false;
  const { broker } = brokerFixture({ clientFactory: () => ({
    connect: async () => {}, listTools: async () => { entered.resolve(); await listing.promise; return { tools: requiredTools }; },
    callTool: async () => { calls++; return { structuredContent: { synthetic: true } }; },
  }) });
  const original = broker.connect();
  await entered.promise;
  assert.equal(broker.connected, false, "a connected transport is not a validated tool session");
  assert.equal(broker.status().connected, false);
  const concurrent = broker.connect().then(result => { joined = true; return result; });
  const query = broker.call("quote", {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(joined, false); assert.equal(calls, 0);
  listing.resolve();
  const [, , result] = await Promise.all([original, concurrent, query]);
  assert.deepEqual(result, { synthetic: true }); assert.equal(calls, 1);
  assert.equal(broker.connected, true); assert.equal(broker.status().connected, true);
  await broker.disconnect();
});

test("disconnect waits for a pending callback start and cleans its late listener before reconnect", async () => {
  const start = deferred(), entered = deferred();
  let listeners = 0, closes = 0, callbackCount = 0;
  const { broker } = brokerFixture({ callbackFactory: () => {
    const first = callbackCount++ === 0;
    return { redirectUrl: "http://127.0.0.1:54321/oauth/callback", setExpectedState() {},
      start: async () => { if (first) { entered.resolve(); await start.promise; } listeners++; },
      close: async () => { closes++; listeners--; } };
  } });
  const old = assert.rejects(broker.connect(), { code: "STALE_LONGBRIDGE_AUTHORIZATION_GENERATION" });
  await entered.promise;
  const disconnect = broker.disconnect();
  const replacement = broker.connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(callbackCount, 1);
  start.resolve();
  await Promise.all([old, disconnect, replacement]);
  assert.equal(callbackCount, 2); assert.equal(closes, 2); assert.equal(listeners, 0);
  assert.equal(broker.connected, true);
  await broker.disconnect();
});

test("validated tools are not announced while callback cleanup can still be superseded", async () => {
  const draining = deferred(), release = deferred(), events = [];
  let callbackCount = 0, closes = 0;
  const { broker } = brokerFixture({
    onStatus: ({ state }) => events.push(state),
    callbackFactory: () => {
      const first = ++callbackCount === 1;
      return {
        redirectUrl: "http://127.0.0.1:54321/oauth/callback",
        start: async () => {}, setExpectedState() {},
        async close() {
          closes++;
          if (first) { draining.resolve(); await release.promise; }
        },
      };
    },
  });
  const old = assert.rejects(broker.connect(), { code: "STALE_LONGBRIDGE_AUTHORIZATION_GENERATION" });
  await draining.promise;
  assert.equal(broker.connected, false);
  assert.equal(broker.supports("stock_positions"), false);
  assert.ok(!events.includes("connected"));
  const disconnect = broker.disconnect();
  const replacement = broker.connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(callbackCount, 1);
  release.resolve();
  await Promise.all([old, disconnect, replacement]);
  assert.equal(closes, 2);
  assert.equal(events.filter(state => state === "connected").length, 1);
  assert.equal(broker.connected, true);
  await broker.disconnect();
});

test("disconnect settles a pending browser callback and prevents its generation from connecting", { timeout: 5000 }, async () => {
  const waiting = deferred();
  const { broker } = brokerFixture({
    authFn: async () => "REDIRECT",
    callbackFactory: () => {
      const callback = new OAuthLoopbackServer({ port: 0 });
      const wait = callback.waitForCallback.bind(callback);
      callback.waitForCallback = () => { waiting.resolve(); return wait(); };
      return callback;
    },
  });
  const connection = assert.rejects(broker.connect(), { code: "STALE_LONGBRIDGE_AUTHORIZATION_GENERATION" });
  await waiting.promise;
  await broker.disconnect();
  await connection;
  assert.equal(broker.connected, false);
  assert.equal(broker.authorizationCallbacks.size, 0);
});

test("late transport cleanup cannot erase a replacement session or its tool catalog", async () => {
  const closing = deferred(), entered = deferred();
  const { broker } = brokerFixture();
  broker.client = { callTool: async () => { throw new Error("fetch failed"); } };
  broker.transport = { close: async () => { entered.resolve(); await closing.promise; } };
  broker.tools.set("quote", {});
  const old = assert.rejects(broker.call("quote", {}), error => error instanceof LongbridgeToolError && error.kind === "transport");
  await entered.promise;
  await broker.connect();
  const replacement = broker.client;
  closing.resolve(); await old;
  assert.equal(broker.client, replacement); assert.equal(broker.connected, true); assert.equal(broker.supports("quote"), true);
  await broker.disconnect();
});

test("explicit credential deletion finishes before a concurrent reconnect can write new authorization", async () => {
  const deleting = deferred(), entered = deferred(), store = memoryStore();
  let deletes = 0, authCalls = 0;
  store.delete = async key => { if (deletes++ === 0) { entered.resolve(); await deleting.promise; } store.values.delete(key); };
  const { broker } = brokerFixture({ store, authFn: async provider => {
    authCalls++;
    await provider.saveClientInformation({ client_id: "synthetic-new-client", issuer: currentIssuer });
    await provider.saveTokens({ access_token: "synthetic-new-access", issuer: currentIssuer });
    return "AUTHORIZED";
  } });
  const disconnect = broker.disconnect({ forget: true });
  await entered.promise;
  const reconnect = broker.connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(authCalls, 0);
  deleting.resolve(); await Promise.all([disconnect, reconnect]);
  assert.equal(authCalls, 1);
  assert.equal((await store.get(`${broker.credentialPrefix}:tokens`)).access_token, "synthetic-new-access");
  await broker.disconnect();
});

test("typed security failures stay non-retryable through tool wrapping and close only the active connection", async () => {
  const store = memoryStore({ "synthetic:tokens": { access_token: "synthetic-kept" } });
  const { broker } = brokerFixture({ store });
  let closes = 0;
  const cause = new Error("Rejected an unexpected Longbridge authorization URL.");
  cause.code = "LONGBRIDGE_OAUTH_ENDPOINT_REJECTED";
  broker.client = { callTool: async () => { throw cause; } };
  broker.transport = { close: async () => { closes++; } };
  broker.tools.set("quote", {});
  await assert.rejects(broker.call("quote", {}), error => {
    assert.deepEqual(classifyLongbridgeError(error), { kind: "security", code: null, retryable: false, reauth: false });
    return true;
  });
  assert.equal(closes, 1); assert.equal(broker.connected, false);
  assert.deepEqual(await store.get("synthetic:tokens"), { access_token: "synthetic-kept" });
});
