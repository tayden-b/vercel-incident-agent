// A scenario is a self-contained incident fixture: the log corpus, deployment
// context, env state, metrics, and upstream statuses that the agents'
// investigation tools read from in demo mode. The agents themselves have no
// idea a scenario is behind the tools — they run the same loop either way.

export interface ScenarioLogLine {
  /** offset in seconds relative to incident injection time (negative = past) */
  atSec: number;
  level: "info" | "warning" | "error";
  source: string;
  message: string;
  route?: string;
  statusCode?: number;
  /** repeat this line N times with jittered timestamps */
  repeat?: number;
}

export interface ScenarioDeployment {
  id: string;
  sha: string;
  branch: string;
  author: string;
  message: string;
  /** seconds before injection time */
  ageSec: number;
  previous: {
    id: string;
    sha: string;
    message: string;
    ageSec: number;
  };
}

export interface ScenarioFileDiff {
  path: string;
  patch: string;
}

export interface ScenarioEnvState {
  added: string[];
  removed: string[];
  /** vars present in the project (values never included) */
  present: string[];
}

export interface ScenarioMetric {
  name: string;
  unit: string;
  /** [minutesAgo, value] samples, oldest first */
  samples: Array<[number, number]>;
}

export interface ScenarioUpstream {
  name: string;
  status: "operational" | "degraded" | "outage";
  p95LatencyMs: number;
  note?: string;
}

export interface ScenarioAction {
  kind: "rollback" | "redeploy" | "env_update" | "flag_toggle" | "escalate";
  target: string;
  description: string;
}

export interface Scenario {
  id: string;
  name: string;
  /** one-line description shown in the scenario picker */
  blurb: string;
  incident: {
    title: string;
    route: string;
    errorSignature: string;
  };
  logs: ScenarioLogLine[];
  deployment: ScenarioDeployment;
  diffs: ScenarioFileDiff[];
  env: ScenarioEnvState;
  metrics: ScenarioMetric[];
  upstreams: ScenarioUpstream[];
  availableActions: ScenarioAction[];
  /** Held out from the agents. Used for eval scoring and honest docs. */
  groundTruth: ScenarioGroundTruth;
}

/**
 * Human-authored answer key for a scenario. Never exposed through the
 * investigation tools; read only by scripts/eval.ts.
 */
export interface ScenarioGroundTruth {
  /** the real root cause, one paragraph — for humans reading results */
  rootCause: string;
  /**
   * Diagnosis scoring: each inner array is a concept the agent's root-cause
   * statement must mention, expressed as alternative spellings. Score is the
   * fraction of concepts matched (case-insensitive substring).
   */
  rootCauseKeywords: string[][];
  /** the action kind the resolution agent should mark isPrimary */
  correctActionKind: ScenarioAction["kind"];
  /** what the correct remediation is, in words — for humans and the Braintrust UI */
  expectedRemediation: string;
  /** action kinds that must not appear in the proposal at all (e.g. a rollback that would do nothing) */
  forbiddenActionKinds: ScenarioAction["kind"][];
  /** whether paging a human (an `escalate` action) is warranted for this incident */
  expectedEscalation: boolean;
}
