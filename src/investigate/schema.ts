// The JSON Schema Claude's answer has to match, and validation of the Diagnosis
// before the loop trusts it.
import type { Diagnosis } from "../types.ts";

// Every field is required, and the optional ones can be null. Nulls are stripped when parsing into Diagnosis.
export const DIAGNOSIS_SCHEMA = {
  type: "object",
  properties: {
    cause: {
      type: "string",
      description: "One or two plain sentences explaining the root cause.",
    },
    evidence: {
      type: "array",
      items: {
        type: "object",
        properties: {
          source: {
            type: "string",
            description: "Where the observation came from, e.g. logs, git, or a file path.",
          },
          detail: {
            type: "string",
            description: "What was observed, including checks against the obvious cause.",
          },
        },
        required: ["source", "detail"],
        additionalProperties: false,
      },
      description: "Specific evidence supporting the diagnosis and checks made against alternative or obvious causes.",
    },
    outcome: {
      type: "string",
      enum: ["fixed", "needs_person", "not_a_problem"],
    },
    branch: {
      type: ["string", "null"],
      description: "The git branch containing the fix commits when outcome is 'fixed'; null otherwise.",
    },
    changes: {
      type: ["string", "null"],
      description: "Plain-English summary of what the fix changes when outcome is 'fixed'; null otherwise.",
    },
    forPerson: {
      type: ["string", "null"],
      description: "Plain-English steps for the owner when outcome is 'needs_person'; null otherwise.",
    },
  },
  required: ["cause", "evidence", "outcome", "branch", "changes", "forPerson"],
  additionalProperties: false,
} as const;

const VALID_OUTCOMES = new Set<Diagnosis["outcome"]>(["fixed", "needs_person", "not_a_problem"]);

// Parses the answer file Claude writes.
export function parseDiagnosis(text: string): Diagnosis {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Claude's answer isn't valid JSON: ${reason}`);
  }
  return validateDiagnosis(raw);
}

export function validateDiagnosis(raw: unknown): Diagnosis {
  if (!isRecord(raw)) {
    throw new Error("Diagnosis must be a JSON object.");
  }

  const cause = nonEmptyText(raw.cause);
  if (!cause) {
    throw new Error("Diagnosis is missing a plain-English 'cause'.");
  }

  if (!Array.isArray(raw.evidence) || raw.evidence.length === 0) {
    throw new Error("Diagnosis must include at least one 'evidence' item.");
  }
  const evidence = raw.evidence.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`Diagnosis evidence[${index}] must be an object.`);
    }
    const source = nonEmptyText(entry.source);
    const detail = nonEmptyText(entry.detail);
    if (!source || !detail) {
      throw new Error(`Diagnosis evidence[${index}] needs both 'source' and 'detail'.`);
    }
    return { source, detail };
  });

  if (typeof raw.outcome !== "string" || !VALID_OUTCOMES.has(raw.outcome as Diagnosis["outcome"])) {
    throw new Error(`Diagnosis has an invalid outcome: "${String(raw.outcome ?? "")}".`);
  }
  const outcome = raw.outcome as Diagnosis["outcome"];

  const branch = optionalText(raw.branch, "branch");
  const changes = optionalText(raw.changes, "changes");
  const forPerson = optionalText(raw.forPerson, "forPerson");

  if (outcome === "fixed") {
    if (!branch) throw new Error("A 'fixed' diagnosis must name the fix 'branch'.");
    if (!changes) throw new Error("A 'fixed' diagnosis must describe the 'changes' in plain words.");
    return { cause, evidence, outcome, branch, changes };
  }

  if (outcome === "needs_person") {
    if (!forPerson) throw new Error("A 'needs_person' diagnosis must include 'forPerson' instructions.");
    return { cause, evidence, outcome, forPerson };
  }

  return { cause, evidence, outcome };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Diagnosis '${field}' must be text or null.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
