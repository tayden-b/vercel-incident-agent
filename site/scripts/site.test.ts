import assert from "node:assert/strict";
import { test } from "node:test";
import type { Incident } from "../../src/types.ts";
import scenarios from "../lib/scenarios.json" with { type: "json" };
import { scrub, toReplay } from "./replays.ts";
import { buildScenarios } from "./scenarios.ts";

test("the saved problems match the practice shop", () => {
  assert.deepEqual(scenarios, buildScenarios(), "Run: node site/scripts/build-scenarios.ts");
});

test("takes private details out", () => {
  const dirty = [
    "owner@example.org", "+1 555 010 0199", "(555) 010-0199", "https://acme-abc.vercel.app/x?token=1",
    "acme-abc.vercel.app", "/Users/someone/code/acme", "dpl_8aXy12", "203.0.113.7", "Bearer abc.def",
    "sk-or-v1-0123456789abcdef", "A1b2C3d4E5f6G7h8I9j0K1l2", "Acme-Secret-Shop",
  ];
  const clean = scrub(dirty.join(" | "), [{ value: "acme-secret-shop", instead: "practice-shop" }]);
  for (const value of dirty) assert.ok(!clean.includes(value), value);
  assert.match(clean, /practice-shop/);
  assert.equal(scrub("Search is slow: took 118ms at 2026-03-04T05:00:00Z"), "Search is slow: took 118ms at 2026-03-04T05:00:00Z");
});

test("catches bare numbers, short IPv6 and emails holding a known name", () => {
  const known = [{ value: "alex", instead: "[user]" }, { value: "acme", instead: "practice-shop" }];
  const dirty = [
    "5550100199", "15550100199", "555 010 0199", "2001:db8::1", "::1", "fe80::1%en0", "::ffff:203.0.113.7",
    "ip:2001:db8::1", "code:de:2001:db8::2.", "[2001:db8::1]:443", "2001:0db8:0000:0000:0000:ff00:0042:8329",
    "alex@company.example", "alex%40company.example", "sam@acme.example",
  ];
  for (const value of dirty) {
    const clean = scrub(`from ${value} now`, known);
    assert.doesNotMatch(clean, /555|db8|fe80|ffff|::|ff00|company|acme|sam/, `${value} became ${clean}`);
  }
  for (const fine of ["at 12:00:00", "Error: took 118ms", "lib/search.ts:12:5"]) assert.equal(scrub(fine, known), fine);
});

test("a saved incident becomes a replay with nothing private in it", () => {
  const incident: Incident = {
    id: "acme-20260101-ab12", project: "acme", openedAt: "2026-01-01T12:00:00.000Z", state: "needs_person", attempts: 1,
    previewUrl: "https://acme-preview.vercel.app",
    signal: {
      project: "acme", kind: "errors", key: "k", summary: "acme: checkout fails", seenAt: "2026-01-01T12:00:00.000Z",
      logs: [{ at: "2026-01-01T12:00:00.000Z", level: "error", message: "no card for owner@example.org", deploymentId: "dpl_1" }],
    },
    diagnosis: {
      cause: "Down.", outcome: "needs_person", forPerson: "Email owner@example.org",
      evidence: [{ source: "logs", detail: "from 203.0.113.7" }],
    },
    timeline: [
      { at: "2026-01-01T12:00:00.000Z", text: "Found: acme: checkout fails" },
      { at: "2026-01-01T12:00:30.000Z", text: "Cause: Down." },
    ],
  };
  const replay = toReplay(incident, "run-1", [{ value: "acme", instead: "practice-shop" }]);
  assert.equal(replay.steps[1]!.seconds, 30);
  assert.equal(replay.steps[1]!.lines!.length, 2);
  assert.doesNotMatch(JSON.stringify(replay), /acme|owner@|203\.0|dpl_|vercel\.app/);
});
