import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { createPageCheck } from "./pages.ts";

describe("PageCheck", () => {
  test("returns ok for 2xx responses and not-ok for 4xx/5xx", async () => {
    const check = createPageCheck({
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/ok")) return new Response("hello", { status: 200, statusText: "OK" });
        if (url.endsWith("/missing")) return new Response("nope", { status: 404, statusText: "Not Found" });
        return new Response("boom", { status: 503, statusText: "Service Unavailable" });
      },
    });

    assert.deepEqual(await check.load("https://shop.example.com/ok"), {
      ok: true,
      status: 200,
      detail: "HTTP 200 OK",
    });
    assert.deepEqual(await check.load("https://shop.example.com/missing"), {
      ok: false,
      status: 404,
      detail: "HTTP 404 Not Found",
    });
    assert.deepEqual(await check.load("https://shop.example.com/down"), {
      ok: false,
      status: 503,
      detail: "HTTP 503 Service Unavailable",
    });
  });

  test("turns network errors into a failed result instead of throwing", async () => {
    const cause = new Error("connect ECONNREFUSED 127.0.0.1:9999");
    const check = createPageCheck({
      fetch: async () => {
        throw new TypeError("fetch failed", { cause });
      },
    });

    const result = await check.load("https://shop.example.com/");
    assert.equal(result.ok, false);
    assert.equal(result.status, 0);
    assert.match(result.detail, /ECONNREFUSED/);
  });

  test("turns timeouts into a failed result instead of throwing", async () => {
    const check = createPageCheck({
      timeoutMs: 25,
      fetch: async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });

    const result = await check.load("https://shop.example.com/slow");
    assert.equal(result.ok, false);
    assert.equal(result.status, 0);
    assert.match(result.detail, /timed out/i);
  });

  test("works against a real local HTTP server", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(500);
      res.end("broken");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const check = createPageCheck({ timeoutMs: 2_000 });
      const ok = await check.load(`http://127.0.0.1:${port}/api/health`);
      const bad = await check.load(`http://127.0.0.1:${port}/broken`);
      assert.equal(ok.ok, true);
      assert.equal(ok.status, 200);
      assert.equal(bad.ok, false);
      assert.equal(bad.status, 500);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
