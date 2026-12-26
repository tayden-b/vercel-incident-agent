// Command-line tools for reading incidents and approving or rejecting fixes:
//   npm run incidents [id]
//   npm run approve <id>
//   npm run reject <id>
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, type Decision, type StoredIncident } from "../store.ts";
import { cleanInline } from "./words.ts";

export type CliOptions = {
  dataDir?: string;
  now?: () => Date;
};

export type CliResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

const STATE_LABELS: Record<StoredIncident["state"], string> = {
  open: "open",
  investigating: "investigating",
  waiting_for_approval: "waiting for approval",
  shipping: "shipping",
  watching: "watching",
  resolved: "resolved",
  needs_person: "needs you",
  rejected: "rejected",
};

const INCIDENT_ID_PATTERN = /^[a-z0-9_-]+$/i;

export function runCli(argv: string[], options: CliOptions = {}): CliResult {
  const { command, arg, dirFromFlag, flagError } = parseArgs(argv);
  if (flagError) {
    return { exitCode: 1, stdout: "", stderr: `${flagError}\n` };
  }

  const dataDir = dirFromFlag ?? options.dataDir ?? process.env.INCIDENT_DATA_DIR ?? "data";
  const now = options.now ?? (() => new Date());

  switch (command) {
    case "list":
    case "incidents":
      return handleList(dataDir, arg);
    case "approve":
      return handleDecision(dataDir, "approve", arg, now);
    case "reject":
      return handleDecision(dataDir, "reject", arg, now);
    default:
      return {
        exitCode: 1,
        stdout: "",
        stderr:
          "Usage:\n"
          + "  npm run incidents [id]\n"
          + "  npm run approve <id>\n"
          + "  npm run reject <id>\n",
      };
  }
}

function handleList(dataDir: string, id: string | undefined): CliResult {
  if (id !== undefined && !INCIDENT_ID_PATTERN.test(id)) {
    return { exitCode: 1, stdout: "", stderr: `That isn't an incident id: ${id}\n` };
  }
  if (!existsSync(dataDir)) {
    if (id !== undefined) {
      return { exitCode: 1, stdout: "", stderr: `There's no incident called ${id}.\n` };
    }
    return { exitCode: 0, stdout: "No incidents yet.\n", stderr: "" };
  }

  const store = new Store(dataDir);
  if (id !== undefined) {
    const incident = store.get(id);
    if (!incident) {
      return { exitCode: 1, stdout: "", stderr: `There's no incident called ${id}.\n` };
    }
    return {
      exitCode: 0,
      stdout: `${formatIncidentDetail(incident, store.decision(incident.id))}\n`,
      stderr: "",
    };
  }

  const incidents = store.list();
  if (incidents.length === 0) {
    return { exitCode: 0, stdout: "No incidents yet.\n", stderr: "" };
  }

  return {
    exitCode: 0,
    stdout: `${formatIncidentList(incidents, (incidentId) => store.decision(incidentId))}\n`,
    stderr: "",
  };
}

function handleDecision(
  dataDir: string,
  answer: Decision["answer"],
  id: string | undefined,
  now: () => Date,
): CliResult {
  if (!id) {
    const hint = waitingHint(dataDir);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Usage: npm run ${answer} <id>${hint}\n`,
    };
  }
  if (!INCIDENT_ID_PATTERN.test(id)) {
    return { exitCode: 1, stdout: "", stderr: `That isn't an incident id: ${id}\n` };
  }
  if (!existsSync(dataDir)) {
    return { exitCode: 1, stdout: "", stderr: `There's no incident called ${id}.\n` };
  }

  const store = new Store(dataDir);
  const existingIncident = store.get(id);
  const previousDecision = existingIncident ? store.decision(id) : undefined;

  try {
    store.decide(id, answer, now());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${detail}\n` };
  }

  const alreadySame =
    previousDecision !== undefined
    && existingIncident !== undefined
    && previousDecision.attempt === existingIncident.attempts
    && previousDecision.answer === answer;

  if (answer === "approve") {
    const suffix = alreadySame ? " (already recorded)" : "";
    return {
      exitCode: 0,
      stdout: `Approved ${id}${suffix}. The fix will ship on the next check.\n`,
      stderr: "",
    };
  }

  const suffix = alreadySame ? " (already recorded)" : "";
  return {
    exitCode: 0,
    stdout: `Rejected ${id}${suffix}. The fix won't be shipped.\n`,
    stderr: "",
  };
}

function waitingHint(dataDir: string): string {
  if (!existsSync(dataDir)) return "";
  const store = new Store(dataDir);
  const waiting = store.list().filter((incident) => incident.state === "waiting_for_approval");
  if (waiting.length === 0) return "\nNo incidents are waiting for approval right now.";
  const lines = waiting.map((incident) => `  ${incident.id}  (${incident.project})`);
  return `\nWaiting for approval:\n${lines.join("\n")}`;
}

export function formatIncidentList(
  incidents: StoredIncident[],
  getDecision: (id: string) => Decision | undefined = () => undefined,
): string {
  // Show newest first so the current problem is at the top.
  const ordered = [...incidents].reverse();
  return ordered.map((incident) => formatSummaryBlock(incident, getDecision(incident.id))).join("\n\n");
}

function formatSummaryBlock(incident: StoredIncident, decision: Decision | undefined): string {
  const lines: string[] = [
    `${incident.id}  [${STATE_LABELS[incident.state]}]  ${cleanInline(incident.project)}  (opened ${incident.openedAt})`,
    `  Found: ${cleanInline(incident.signal.summary)}`,
  ];

  if (incident.rolledBackTo) {
    lines.push(`  Rolled back to: ${cleanInline(incident.rolledBackTo)}`);
  }
  if (incident.diagnosis?.cause) {
    lines.push(`  Cause: ${cleanInline(incident.diagnosis.cause)}`);
  }
  if (incident.diagnosis?.changes) {
    lines.push(`  Fix: ${cleanInline(incident.diagnosis.changes)}`);
  }
  if (incident.diagnosis?.forPerson) {
    lines.push(`  Next: ${cleanInline(incident.diagnosis.forPerson)}`);
  }
  if (incident.previewUrl) {
    lines.push(`  Preview: ${cleanInline(incident.previewUrl)}`);
  }

  if (incident.state === "waiting_for_approval") {
    if (decision && decision.attempt === incident.attempts) {
      const verb = decision.answer === "approve" ? "approved" : "rejected";
      lines.push(`  Answer recorded: ${verb} at ${decision.at} (waiting for next check)`);
    } else {
      lines.push(`  Decide: npm run approve ${incident.id}  |  npm run reject ${incident.id}`);
    }
  }

  return lines.join("\n");
}

export function formatIncidentDetail(incident: StoredIncident, decision: Decision | undefined): string {
  const lines: string[] = [formatSummaryBlock(incident, decision)];

  if (incident.diagnosis?.branch) {
    lines.push(`  Branch: ${cleanInline(incident.diagnosis.branch)}`);
  }
  lines.push(`  Attempts: ${incident.attempts}`);

  if (incident.diagnosis && incident.diagnosis.evidence.length > 0) {
    lines.push("  Evidence:");
    for (const item of incident.diagnosis.evidence) {
      lines.push(`    - ${cleanInline(item.source)}: ${cleanInline(item.detail)}`);
    }
  }

  if (incident.timeline.length > 0) {
    lines.push("  Timeline:");
    for (const entry of incident.timeline) {
      lines.push(`    ${entry.at}  ${cleanInline(entry.text)}`);
    }
  }

  return lines.join("\n");
}

function parseArgs(argv: string[]): {
  command?: string;
  arg?: string;
  dirFromFlag?: string;
  flagError?: string;
} {
  const positional: string[] = [];
  let dirFromFlag: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        return { flagError: "Expected a folder path after --dir." };
      }
      dirFromFlag = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--dir=")) {
      const value = token.slice("--dir=".length);
      if (!value) {
        return { flagError: "Expected a folder path after --dir=." };
      }
      dirFromFlag = value;
      continue;
    }
    positional.push(token);
  }

  return {
    command: positional[0],
    arg: positional[1],
    dirFromFlag,
  };
}

const isMainModule =
  process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const result = runCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
