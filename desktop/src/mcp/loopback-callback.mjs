import { createServer } from "node:http";

// Allow the tiny localhost response to flush before retiring any browser
// preconnects or incomplete requests that would otherwise hold close() open.
const CALLBACK_DRAIN_MS = 250;

const SUCCESS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>长桥授权完成</title>
<style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#0b0f12;color:#e8f0f2;font:16px system-ui}.card{max-width:440px;padding:32px;border:1px solid #263139;border-radius:16px;background:#12181d}p{color:#9aabb4;line-height:1.7}</style>
</head><body><div class="card"><h1>长桥授权完成</h1><p>你可以关闭此页面并返回「交易驾驶舱」。应用只会调用账户、仓位、行情、历史订单与成交查询工具，不具备下单能力。</p></div></body></html>`;

export class OAuthLoopbackServer {
  constructor({ port = 37819, path = "/oauth/callback", timeoutMs = 5 * 60 * 1000 } = {}) {
    this.port = port;
    this.path = path;
    this.timeoutMs = timeoutMs;
    this.server = null;
    this.closing = null;
    this.pending = null;
    this.timer = null;
    this.expectedState = null;
  }

  get redirectUrl() {
    return `http://127.0.0.1:${this.port}${this.path}`;
  }

  setExpectedState(value) {
    this.expectedState = String(value || "");
  }

  async start() {
    if (this.closing) await this.closing;
    if (this.server) return;
    const pending = {};
    pending.promise = new Promise((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
    });
    // An existing grant needs no redirect. An early timeout or cancellation
    // may also happen before waitForCallback() attaches its own observer.
    void pending.promise.catch(() => {});
    this.pending = pending;

    const server = createServer((request, response) => {
      response.setHeader("Connection", "close");
      if (this.server !== server) {
        response.writeHead(410).end("Authorization window closed");
        return;
      }
      const url = new URL(request.url ?? "/", this.redirectUrl);
      if (url.pathname !== this.path) {
        response.writeHead(404).end("Not found");
        return;
      }
      if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET" }).end("Method not allowed");
        return;
      }

      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");

      if (!this.expectedState || state !== this.expectedState) {
        response.writeHead(400, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        response.end("Invalid OAuth state. The authorization window remains active.");
        return;
      }

      if (error || !code) {
        response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Longbridge authorization failed. Return to Trading Cockpit.");
        pending.reject(new Error(error || "Authorization code missing."));
        return;
      }

      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(SUCCESS_HTML);
      pending.resolve({ code, state });
    });

    this.server = server;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address && typeof address === "object") this.port = address.port;
    this.timer = setTimeout(() => {
      if (this.server !== server) return;
      pending.reject(new Error("Longbridge authorization timed out."));
      void this.close();
    }, this.timeoutMs);
    this.timer.unref?.();
  }

  waitForCallback() {
    if (!this.pending?.promise) {
      throw new Error("OAuth callback server has not started.");
    }
    return this.pending.promise;
  }

  close() {
    if (this.closing) return this.closing;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const current = this.server;
    this.server = null;
    if (!current) return Promise.resolve();
    this.expectedState = null;
    this.pending.reject(new Error("Longbridge authorization callback closed."));
    this.closing = new Promise((resolve) => {
      const drain = setTimeout(() => current.closeAllConnections(), CALLBACK_DRAIN_MS);
      drain.unref?.();
      current.close(() => {
        clearTimeout(drain);
        resolve();
      });
    }).finally(() => { this.closing = null; });
    return this.closing;
  }
}
