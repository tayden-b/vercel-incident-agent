import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LogLine } from "../types.ts";
import { deployFailedKey, errorKey, normalizeMessage, normalizePath, pageDownKey, pickBuildError } from "./keys.ts";

describe("signal keys", () => {
  test("slow-search messages with different durations and queries get the same key", () => {
    const first = errorKey({
      path: "/api/search?q=coffee+mug",
      message: "Search is slow: took 142ms (limit 100ms)",
    });
    const second = errorKey({
      path: "/api/search?q=tea+kettle",
      message: "Search is slow: took 2850ms (limit 100ms)",
    });
    const third = errorKey({
      path: "/api/search",
      message: "Search is slow: took 1.4s (limit 100ms)",
    });

    assert.equal(first, second);
    assert.equal(second, third);
    assert.match(first, /^errors:\/api\/search:[0-9a-f]{12}$/);
  });

  test("same problem with different ids, timestamps, hashes, URLs and numbers gets the same key", () => {
    const a = errorKey({
      path: "/api/checkout",
      message:
        "Checkout failed at 2026-01-01T12:00:05.123Z for req_9a8b7c6d (user 550e8400-e29b-41d4-a716-446655440000) " +
        "calling https://payments-a1b2.example.com/charge?attempt=1 (commit 9f8e7d6c5b4a, took 3001ms, rcpt_12345)",
    });
    const b = errorKey({
      path: "/api/checkout",
      message:
        "Checkout failed at 2026-02-14T08:45:19.987Z for req_11223344 (user 123e4567-e89b-12d3-a456-426614174000) " +
        "calling https://payments-z9y8.example.com/charge?attempt=4 (commit 0123456789ab, took 4500ms, rcpt_98765)",
    });

    assert.equal(a, b);
  });

  test("stack trace lines and ANSI codes don't change the key", () => {
    const a = errorKey({
      path: "/api/checkout",
      message: "\u001b[31mCheckout failed: Missing setting PAYMENTS_URL\u001b[39m\n    at paymentsUrl (lib/settings.ts:4:11)",
    });
    const b = errorKey({
      path: "/api/checkout",
      message: "Checkout failed: Missing setting PAYMENTS_URL\n    at paymentsUrl (lib/settings.ts:9:5)\n    at checkout (lib/checkout.ts:14:20)",
    });

    assert.equal(a, b);
  });

  test("dynamic path segments normalize to the same key", () => {
    const a = errorKey({
      path: "/products/42",
      message: "Product lookup failed",
    });
    const b = errorKey({
      path: "/products/999",
      message: "Product lookup failed",
    });
    assert.equal(normalizePath("/products/550e8400-e29b-41d4-a716-446655440000?tab=reviews"), "/products/<id>");
    assert.equal(a, b);
  });

  test("genuinely different problems in practice-app get different keys", () => {
    const missingPaymentsUrl = errorKey({
      path: "/api/checkout",
      message: "Checkout failed: Missing setting PAYMENTS_URL",
    });
    const missingOtherEnv = errorKey({
      path: "/api/checkout",
      message: "Checkout failed: Missing setting CHECKOUT_SECRET",
    });
    const paymentsDown = errorKey({
      path: "/api/checkout",
      message: "Checkout failed: Payment service answered 503: Service unavailable",
    });
    const paymentsTimeout = errorKey({
      path: "/api/checkout",
      message: "Checkout failed: Payment service did not answer: The operation was aborted due to timeout",
    });
    const slowSearch = errorKey({
      path: "/api/search",
      message: "Search is slow: took 180ms (limit 100ms)",
    });

    const keys = [missingPaymentsUrl, missingOtherEnv, paymentsDown, paymentsTimeout, slowSearch];
    assert.equal(new Set(keys).size, keys.length);
  });

  test("normalizer preserves env var names and English words", () => {
    assert.equal(
      normalizeMessage("Checkout failed: Missing setting PAYMENTS_URL"),
      "checkout failed: missing setting payments_url",
    );
    assert.equal(
      normalizeMessage("User acceded to feedback from https://shop.example.com/ok: done"),
      "user acceded to feedback from <url>: done",
    );
  });

  test("deployFailedKey ignores generic exit-code footer and separates distinct build errors", () => {
    const makeLogs = (errorText: string): LogLine[] => [
      { at: "2026-01-01T12:00:00.000Z", level: "info", message: 'Running "npm run build"', deploymentId: "dpl_1" },
      { at: "2026-01-01T12:00:05.000Z", level: "error", message: errorText, deploymentId: "dpl_1" },
      {
        at: "2026-01-01T12:00:06.000Z",
        level: "error",
        message: 'Error: Command "npm run build" exited with 1',
        deploymentId: "dpl_1",
      },
    ];

    const typeErrA = makeLogs("Type error: Property 'priceCents' does not exist on type 'Product' at line 14.");
    const typeErrB = makeLogs("Type error: Property 'priceCents' does not exist on type 'Product' at line 29.");
    const missingMod = makeLogs("Module not found: Can't resolve './payments'");

    assert.equal(pickBuildError(typeErrA), "Type error: Property 'priceCents' does not exist on type 'Product' at line 14.");
    assert.equal(deployFailedKey(typeErrA, "dpl_1"), deployFailedKey(typeErrB, "dpl_2"));
    assert.notEqual(deployFailedKey(typeErrA, "dpl_1"), deployFailedKey(missingMod, "dpl_3"));
  });

  test("deployFailedKey falls back to deployment id when build logs have no error lines", () => {
    assert.equal(deployFailedKey([], "dpl_fallback_1"), "deploy_failed:dpl_fallback_1");
  });

  test("pageDownKey normalizes query strings", () => {
    assert.equal(pageDownKey("/api/health"), "page_down:/api/health");
    assert.equal(pageDownKey("/api/health?check=1"), "page_down:/api/health");
  });
});

test("build wrapper lines don't hide which error broke the build", () => {
  const build = (error: string): LogLine[] => [
    error,
    "Next.js build worker exited with code: 1 and signal: null",
    'Error: Command "npm run build" exited with 1',
  ].map((message) => ({ at: "2026-01-01T12:00:00.000Z", level: "error", message, deploymentId: "dpl_x" }));

  const price = build("Type error: Property 'salePriceCents' does not exist on type 'Product'.");
  const missing = build("Module not found: Can't resolve './gone'");
  assert.match(pickBuildError(price)!, /salePriceCents/);
  assert.notEqual(deployFailedKey(price), deployFailedKey(missing));
});

test("a number getting longer, or a hash with no letters, doesn't change the key", () => {
  const key = (value: string) => errorKey({ message: `Order ${value} failed` });
  for (const value of ["1000000", "1234567890123456", "a1b2c3d"]) assert.equal(key(value), key("999999"), value);
});
