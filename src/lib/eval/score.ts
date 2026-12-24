import type { ScenarioGroundTruth } from "../scenarios";
import type { DiagnosisReport, ResolutionReport } from "../agents/reports";

// Pure scorers over a finished investigation. Deterministic on purpose:
// no LLM-as-judge, so a score change means the agent changed, not the judge.
// Each returns 0..1 plus the facts a human needs to disagree with it.

export interface EvalOutput {
  resolution: ResolutionReport;
  diagnoses: Array<{ hypothesis: string; report: DiagnosisReport }>;
}

export interface ScoreResult {
  name: string;
  score: number;
  detail: string;
}

/** Fraction of ground-truth concepts the stated root cause mentions. */
export function scoreDiagnosis(out: EvalOutput, gt: ScenarioGroundTruth): ScoreResult {
  const text = `${out.resolution.rootCause}\n${out.resolution.summary}`.toLowerCase();
  const hits = gt.rootCauseKeywords.map((alts) => alts.some((a) => text.includes(a.toLowerCase())));
  const matched = hits.filter(Boolean).length;
  const missed = gt.rootCauseKeywords.filter((_, i) => !hits[i]).map((alts) => alts[0]);
  return {
    name: "diagnosis",
    score: gt.rootCauseKeywords.length === 0 ? 1 : matched / gt.rootCauseKeywords.length,
    detail: missed.length ? `missed: ${missed.join(", ")}` : "all concepts present",
  };
}

/**
 * 1 if the primary action has the correct kind and no forbidden kind appears
 * anywhere in the proposal; 0 otherwise. A forbidden action (e.g. proposing a
 * rollback for an upstream outage) zeroes the score even as a secondary,
 * because a tired human approves secondaries too.
 */
export function scoreRemediation(out: EvalOutput, gt: ScenarioGroundTruth): ScoreResult {
  const primary = out.resolution.actions.find((a) => a.isPrimary) ?? out.resolution.actions[0];
  const forbidden = out.resolution.actions.filter((a) => gt.forbiddenActionKinds.includes(a.kind)).map((a) => a.kind);
  const primaryOk = primary?.kind === gt.correctActionKind;
  const parts = [`primary=${primary?.kind ?? "none"} (want ${gt.correctActionKind})`];
  if (forbidden.length) parts.push(`forbidden proposed: ${forbidden.join(", ")}`);
  return { name: "remediation", score: primaryOk && forbidden.length === 0 ? 1 : 0, detail: parts.join("; ") };
}

/**
 * Escalation discipline. 1 when the presence of an `escalate` action matches
 * ground truth. The "unnecessary escalation" case is what the scorecard
 * reports as a rate: paging a human for an incident the agent could have
 * resolved is the failure mode that erodes trust fastest.
 */
export function scoreEscalation(out: EvalOutput, gt: ScenarioGroundTruth): ScoreResult {
  const escalated = out.resolution.actions.some((a) => a.kind === "escalate");
  if (escalated === gt.expectedEscalation) {
    return { name: "escalation", score: 1, detail: escalated ? "escalated as expected" : "no escalation, none needed" };
  }
  return {
    name: "escalation",
    score: 0,
    detail: escalated ? "unnecessary escalation" : "missed escalation",
  };
}

export function isUnnecessaryEscalation(out: EvalOutput, gt: ScenarioGroundTruth): boolean {
  return !gt.expectedEscalation && out.resolution.actions.some((a) => a.kind === "escalate");
}

export function scoreAll(out: EvalOutput, gt: ScenarioGroundTruth): ScoreResult[] {
  return [scoreDiagnosis(out, gt), scoreRemediation(out, gt), scoreEscalation(out, gt)];
}
