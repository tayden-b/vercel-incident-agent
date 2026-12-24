import assert from "node:assert/strict";
import { test } from "node:test";
import { isSafeBranch, mayShip } from "./rules.ts";
import type { StoredIncident } from "./store.ts";

const approved: StoredIncident = {
  id: "shop-1", project: "shop", openedAt: "2026-01-01T00:00:00.000Z", state: "shipping", attempts: 1,
  signal: { project: "shop", kind: "errors", key: "k", summary: "s", seenAt: "2026-01-01T00:00:00.000Z", logs: [] },
  diagnosis: { cause: "c", evidence: [], outcome: "fixed", branch: "fix/a" },
  previewUrl: "https://preview.example", timeline: [], progress: { checked: true, outbox: [] },
};

test("only an approved, checked fix may ship", () => {
  assert.ok(mayShip(approved, "fix/a").ok);
  assert.ok(!mayShip(undefined, "fix/a").ok);
  assert.ok(!mayShip({ ...approved, state: "waiting_for_approval" }, "fix/a").ok);
  assert.ok(!mayShip(approved, "fix/b").ok);
  assert.ok(!mayShip({ ...approved, progress: { outbox: [] } }, "fix/a").ok);
});

test("main branches and option-like names are never fix branches", () => {
  for (const branch of ["main", "master", "production", "HEAD", "", "--force", "a..b", "a b"]) {
    assert.ok(!isSafeBranch(branch), branch);
  }
  assert.ok(isSafeBranch("fix/checkout-setting"));
});
