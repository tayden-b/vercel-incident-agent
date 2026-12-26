import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DIAGNOSIS_SCHEMA, parseDiagnosisOutput, validateDiagnosis } from "./schema.ts";

describe("DIAGNOSIS_SCHEMA", () => {
  test("requires all Diagnosis fields and disallows extra properties", () => {
    assert.equal(DIAGNOSIS_SCHEMA.type, "object");
    assert.equal(DIAGNOSIS_SCHEMA.additionalProperties, false);
    assert.deepEqual(DIAGNOSIS_SCHEMA.required, [
      "cause",
      "evidence",
      "outcome",
      "branch",
      "changes",
      "forPerson",
    ]);
    assert.deepEqual(DIAGNOSIS_SCHEMA.properties.outcome.enum, [
      "fixed",
      "needs_person",
      "not_a_problem",
    ]);
  });
});

describe("parseDiagnosisOutput", () => {
  test("parses a fixed diagnosis and strips null optional fields", () => {
    const stdout = JSON.stringify({
      threadId: "thr_123",
      output: {
        cause: "Checkout reads an old setting name.",
        evidence: [
          { source: "logs", detail: "Error mentions missing PAYMENT_API_KEY." },
          { source: "git", detail: "Checked payment service status; only checkout changed." },
        ],
        outcome: "fixed",
        branch: "fix/shop-1",
        changes: "Updated checkout to read the current setting name.",
        forPerson: null,
      },
    });

    const diagnosis = parseDiagnosisOutput(stdout);
    assert.deepEqual(diagnosis, {
      cause: "Checkout reads an old setting name.",
      evidence: [
        { source: "logs", detail: "Error mentions missing PAYMENT_API_KEY." },
        { source: "git", detail: "Checked payment service status; only checkout changed." },
      ],
      outcome: "fixed",
      branch: "fix/shop-1",
      changes: "Updated checkout to read the current setting name.",
    });
    assert.equal("forPerson" in diagnosis, false);
  });

  test("parses a stringified output payload", () => {
    const stdout = JSON.stringify({
      threadId: "thr_456",
      output: JSON.stringify({
        cause: "The payment provider is returning 503.",
        evidence: [{ source: "logs", detail: "Upstream 503 started without any deployment." }],
        outcome: "needs_person",
        branch: null,
        changes: null,
        forPerson: "Check the payment provider status page and wait for recovery.",
      }),
    });

    const diagnosis = parseDiagnosisOutput(stdout);
    assert.deepEqual(diagnosis, {
      cause: "The payment provider is returning 503.",
      evidence: [{ source: "logs", detail: "Upstream 503 started without any deployment." }],
      outcome: "needs_person",
      forPerson: "Check the payment provider status page and wait for recovery.",
    });
  });

  test("parses not_a_problem without branch, changes, or forPerson", () => {
    const stdout = JSON.stringify({
      output: {
        cause: "A crawler requested a route that does not exist.",
        evidence: [{ source: "logs", detail: "Single 404 from an external bot; health checks pass." }],
        outcome: "not_a_problem",
        branch: null,
        changes: null,
        forPerson: null,
      },
    });

    assert.deepEqual(parseDiagnosisOutput(stdout), {
      cause: "A crawler requested a route that does not exist.",
      evidence: [{ source: "logs", detail: "Single 404 from an external bot; health checks pass." }],
      outcome: "not_a_problem",
    });
  });

  test("rejects empty, malformed, or missing output", () => {
    assert.throws(() => parseDiagnosisOutput(""), /empty output/i);
    assert.throws(() => parseDiagnosisOutput("{not json"), /invalid JSON/i);
    assert.throws(() => parseDiagnosisOutput(JSON.stringify({ threadId: "thr_1" })), /structured 'output'/i);
    assert.throws(() => parseDiagnosisOutput(JSON.stringify({ output: null })), /structured 'output'/i);
  });
});

describe("validateDiagnosis", () => {
  const base = {
    cause: "Missing null check.",
    evidence: [{ source: "src/app.ts", detail: "Dereferenced undefined item." }],
    outcome: "fixed" as const,
    branch: "fix/null-check",
    changes: "Guarded against missing item.",
    forPerson: null,
  };

  test("rejects missing required fields for each outcome", () => {
    assert.throws(() => validateDiagnosis({ ...base, cause: "   " }), /cause/i);
    assert.throws(() => validateDiagnosis({ ...base, evidence: [] }), /evidence/i);
    assert.throws(() => validateDiagnosis({ ...base, outcome: "shipped" }), /invalid outcome/i);
    assert.throws(() => validateDiagnosis({ ...base, branch: null }), /branch/i);
    assert.throws(() => validateDiagnosis({ ...base, changes: "" }), /changes/i);
    assert.throws(
      () => validateDiagnosis({ ...base, outcome: "needs_person", forPerson: null }),
      /forPerson/i,
    );
  });
});
