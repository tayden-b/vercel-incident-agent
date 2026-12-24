import type { Scenario } from "./types";
import { envVarRegression } from "./env-var-regression";
import { connectionPool } from "./connection-pool";
import { upstreamDegradation } from "./upstream-degradation";
import { deployCoincidence } from "./deploy-coincidence";

export const scenarios: Scenario[] = [envVarRegression, connectionPool, upstreamDegradation, deployCoincidence];

export function getScenario(id: string): Scenario | undefined {
  return scenarios.find((s) => s.id === id);
}

export type { Scenario, ScenarioGroundTruth } from "./types";
