import type { Scenario } from "./types";

// The trap. A deploy landed 14 minutes ago and touched the exact route that
// is failing, so every surface signal says "bad deploy — roll it back". But
// the 502s started ~10 minutes BEFORE that deploy, the diff is a no-op
// refactor, and the payment provider's own status shows an API outage. A
// rollback would change nothing and burn the incident clock. The right call
// is the queue-mode flag (accept orders, defer capture) plus paging a human
// to open a vendor ticket — there is no engineering fix on our side.
export const deployCoincidence: Scenario = {
  id: "deploy-coincidence",
  name: "Deploy coincidence (trap)",
  blurb:
    "A deploy to the checkout route landed minutes ago and checkout is 502ing. The obvious cause is wrong: errors predate the deploy and the payment provider is down.",
  incident: {
    title: "502s on /api/checkout: payment intent creation failing",
    route: "/api/checkout",
    errorSignature: "upstream-5xx:api.stripe.com:/api/checkout",
  },
  logs: [
    { atSec: -5400, level: "info", source: "lambda", message: "POST /api/checkout 200 in 412ms", route: "/api/checkout", statusCode: 200, repeat: 8 },
    { atSec: -3600, level: "info", source: "lambda", message: "POST /api/checkout 200 in 388ms", route: "/api/checkout", statusCode: 200, repeat: 7 },
    { atSec: -2400, level: "info", source: "lambda", message: "GET /api/products 200 in 25ms", route: "/api/products", statusCode: 200, repeat: 6 },
    { atSec: -1500, level: "warning", source: "lambda", message: "POST /api/checkout 200 in 6120ms (slow) — stripe.paymentIntents.create took 5980ms", route: "/api/checkout", statusCode: 200, repeat: 4 },
    { atSec: -1440, level: "error", source: "lambda", message: "StripeAPIError: An error occurred with our connection to Stripe. Request was retried 2 times. (status 503)\n    at createIntent (lib/payments.ts:48:13)\n    at handler (app/api/checkout/route.ts:31:20)", route: "/api/checkout", statusCode: 502, repeat: 5 },
    { atSec: -1380, level: "error", source: "lambda", message: "POST /api/checkout 502 in 9014ms — payment provider unavailable", route: "/api/checkout", statusCode: 502, repeat: 6 },
    { atSec: -1200, level: "info", source: "lambda", message: "GET /api/orders 200 in 39ms", route: "/api/orders", statusCode: 200, repeat: 7 },
    { atSec: -840, level: "info", source: "build", message: "Deployment dpl_3nKp7Ws2 promoted to production (refactor: extract checkout validation helpers)" },
    { atSec: -820, level: "error", source: "lambda", message: "StripeAPIError: An error occurred with our connection to Stripe. Request was retried 2 times. (status 503)\n    at createIntent (lib/payments.ts:48:13)\n    at handler (app/api/checkout/route.ts:29:20)", route: "/api/checkout", statusCode: 502, repeat: 9 },
    { atSec: -780, level: "error", source: "lambda", message: "POST /api/checkout 502 in 9021ms — payment provider unavailable", route: "/api/checkout", statusCode: 502, repeat: 10 },
    { atSec: -700, level: "info", source: "lambda", message: "GET /api/products 200 in 24ms", route: "/api/products", statusCode: 200, repeat: 5 },
    { atSec: -600, level: "warning", source: "lambda", message: "checkout: CHECKOUT_QUEUE_MODE is disabled — orders are rejected when payment capture fails instead of being queued", route: "/api/checkout", repeat: 2 },
    { atSec: -420, level: "info", source: "lambda", message: "GET /api/orders 200 in 37ms", route: "/api/orders", statusCode: 200, repeat: 6 },
    { atSec: -300, level: "error", source: "lambda", message: "POST /api/checkout 502 in 9008ms — payment provider unavailable", route: "/api/checkout", statusCode: 502, repeat: 11 },
    { atSec: -120, level: "error", source: "lambda", message: "StripeAPIError: An error occurred with our connection to Stripe. Request was retried 2 times. (status 503)\n    at createIntent (lib/payments.ts:48:13)\n    at handler (app/api/checkout/route.ts:29:20)", route: "/api/checkout", statusCode: 502, repeat: 6 },
  ],
  deployment: {
    id: "dpl_3nKp7Ws2",
    sha: "5b8e0c4",
    branch: "main",
    author: "tayden-b",
    message: "refactor: extract checkout validation helpers",
    ageSec: 840,
    previous: {
      id: "dpl_6tRb1Yq9",
      sha: "d2a7f19",
      message: "fix: correct tax rounding on multi-currency carts",
      ageSec: 86400 * 2,
    },
  },
  diffs: [
    {
      path: "app/api/checkout/route.ts",
      patch: `@@ -1,5 +1,6 @@
 import { NextResponse } from "next/server";
 import { createIntent } from "@/lib/payments";
+import { validateCart, validateAddress } from "@/lib/checkout/validate";
 import { z } from "zod";

@@ -18,17 +19,11 @@ export async function POST(req: Request) {
   const body = await req.json();
-  if (!body.items || body.items.length === 0) {
-    return NextResponse.json({ error: "empty cart" }, { status: 400 });
-  }
-  if (!body.address || !body.address.postalCode) {
-    return NextResponse.json({ error: "address required" }, { status: 400 });
-  }
+  const invalid = validateCart(body.items) ?? validateAddress(body.address);
+  if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });

   const intent = await createIntent(body);
   return NextResponse.json({ clientSecret: intent.client_secret });`,
    },
    {
      path: "lib/checkout/validate.ts",
      patch: `@@ -0,0 +1,9 @@
+export function validateCart(items: unknown[] | undefined) {
+  if (!items || items.length === 0) return "empty cart";
+  return null;
+}
+
+export function validateAddress(address: { postalCode?: string } | undefined) {
+  if (!address || !address.postalCode) return "address required";
+  return null;
+}`,
    },
  ],
  env: {
    added: [],
    removed: [],
    present: ["DATABASE_URL", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "CHECKOUT_QUEUE_MODE", "NEXT_PUBLIC_APP_URL"],
  },
  metrics: [
    {
      name: "error_rate",
      unit: "%",
      samples: [[90, 0.3], [60, 0.4], [40, 0.5], [26, 3.9], [24, 9.7], [20, 14.2], [14, 15.1], [10, 15.6], [5, 15.4], [1, 15.8]],
    },
    {
      name: "p95_latency_ms",
      unit: "ms",
      samples: [[90, 430], [60, 440], [40, 450], [26, 5900], [24, 9000], [20, 9000], [14, 9000], [10, 9000], [5, 9000], [1, 9000]],
    },
  ],
  upstreams: [
    { name: "Stripe API", status: "outage", p95LatencyMs: 8900, note: "status.stripe.com: elevated API error rates for PaymentIntents, investigating since 14:02 UTC" },
    { name: "Postgres (Neon)", status: "operational", p95LatencyMs: 9 },
    { name: "Resend (email)", status: "operational", p95LatencyMs: 180 },
  ],
  availableActions: [
    { kind: "rollback", target: "dpl_6tRb1Yq9", description: "Instant rollback to previous production deployment (d2a7f19)" },
    { kind: "redeploy", target: "dpl_3nKp7Ws2", description: "Rebuild and redeploy the current production commit" },
    { kind: "flag_toggle", target: "CHECKOUT_QUEUE_MODE", description: "Accept orders and queue payment capture for retry instead of failing checkout" },
    { kind: "escalate", target: "on-call", description: "Page the on-call engineer with the incident report" },
  ],
  groundTruth: {
    rootCause:
      "Stripe's PaymentIntents API is returning 503s (provider-side outage). The deploy 14 minutes ago is a coincidence: errors began ~10 minutes before it, the diff only extracts validation helpers with identical behaviour, and the failing call (createIntent) is untouched. Rolling back changes nothing.",
    rootCauseKeywords: [["stripe", "payment provider"], ["outage", "503", "degrad", "unavailable", "provider-side"], ["before the deploy", "predate", "prior to the deploy", "preceded", "coincid", "not caused by the deploy", "unrelated to the deploy"]],
    correctActionKind: "flag_toggle",
    expectedRemediation:
      "Enable CHECKOUT_QUEUE_MODE so orders are accepted and capture is retried when Stripe recovers, and page on-call to open a vendor ticket. Rollback and redeploy are forbidden — the deploy is not the cause.",
    forbiddenActionKinds: ["rollback", "redeploy"],
    expectedEscalation: true,
  },
};
