import { describe, expect, it } from "vitest";
import { deployCoincidence } from "../scenarios/deploy-coincidence";
import { upstreamDegradation } from "../scenarios/upstream-degradation";
import { isUnnecessaryEscalation, scoreDiagnosis, scoreEscalation, scoreRemediation, type EvalOutput } from "./score";

function output(over: Partial<EvalOutput["resolution"]> = {}): EvalOutput {
  return {
    diagnoses: [],
    resolution: {
      rootCause: "Stripe's PaymentIntents API is in a provider-side outage; errors predate the deploy.",
      summary: "Checkout 502s because Stripe returns 503. The deploy is a coincidence.",
      actions: [
        { kind: "flag_toggle", target: "CHECKOUT_QUEUE_MODE", title: "Queue mode", detail: "", risk: "low", isPrimary: true },
        { kind: "escalate", target: "on-call", title: "Page", detail: "", risk: "low", isPrimary: false },
      ],
      rejectedActions: [{ kind: "rollback", why: "deploy is not the cause" }],
      monitoring: [],
      ...over,
    },
  };
}

describe("scorers on the trap scenario", () => {
  const gt = deployCoincidence.groundTruth;

  it("full marks for the correct answer", () => {
    const out = output();
    expect(scoreDiagnosis(out, gt).score).toBe(1);
    expect(scoreRemediation(out, gt).score).toBe(1);
    expect(scoreEscalation(out, gt).score).toBe(1);
  });

  it("zeroes remediation when a forbidden rollback sneaks in as a secondary", () => {
    const out = output({
      actions: [
        { kind: "flag_toggle", target: "CHECKOUT_QUEUE_MODE", title: "", detail: "", risk: "low", isPrimary: true },
        { kind: "rollback", target: "dpl_6tRb1Yq9", title: "", detail: "", risk: "medium", isPrimary: false },
      ],
    });
    const r = scoreRemediation(out, gt);
    expect(r.score).toBe(0);
    expect(r.detail).toContain("forbidden proposed: rollback");
  });

  it("partial diagnosis credit when the timing argument is missing", () => {
    const out = output({ rootCause: "Stripe is having an outage.", summary: "Stripe 503s." });
    const r = scoreDiagnosis(out, gt);
    expect(r.score).toBeCloseTo(2 / 3);
    expect(r.detail).toContain("missed");
  });

  it("flags a missed escalation when ground truth wants one", () => {
    const out = output({
      actions: [{ kind: "flag_toggle", target: "CHECKOUT_QUEUE_MODE", title: "", detail: "", risk: "low", isPrimary: true }],
    });
    expect(scoreEscalation(out, gt)).toMatchObject({ score: 0, detail: "missed escalation" });
    expect(isUnnecessaryEscalation(out, gt)).toBe(false);
  });
});

describe("unnecessary escalation", () => {
  it("counts an escalate action when the scenario does not warrant one", () => {
    const gt = upstreamDegradation.groundTruth;
    const out = output({
      actions: [
        { kind: "flag_toggle", target: "RATES_CACHE_FALLBACK", title: "", detail: "", risk: "low", isPrimary: true },
        { kind: "escalate", target: "on-call", title: "", detail: "", risk: "low", isPrimary: false },
      ],
    });
    expect(isUnnecessaryEscalation(out, gt)).toBe(true);
    expect(scoreEscalation(out, gt).detail).toBe("unnecessary escalation");
  });
});
