// Incidents on disk. One incident is one folder:
//   data/<id>/incident.json   written only by the loop
//   data/<id>/decision.json   written only when a person approves or rejects
// Two files, so an answer can't be overwritten by a loop that's busy.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Incident } from "./types.ts";

// What the loop has already done, so a restart neither repeats nor skips a step.
export type Progress = {
  rollback?: "started" | "done";
  rolledBackFrom?: string;   // the deployment that was taken down
  investigated?: boolean;    // the current attempt has its diagnosis
  checked?: boolean;         // the current fix passed the project's checks
  ship?: "started";
  liveBefore?: string;       // what was live just before the fix shipped
  shipped?: string;          // the deployment our fix became
  shipSentAt?: string;
  shippedAt?: string;        // when we saw it was live
  stillBroken?: boolean;     // the problem showed up again after shipping
  undo?: "started";
  outbox: string[];          // texts not sent yet
};

export type StoredIncident = Incident & { progress: Progress };

export type Decision = { answer: "approve" | "reject"; attempt: number; at: string };

export class Store {
  readonly dir: string;

  constructor(dir = "data") {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  save(incident: StoredIncident): void {
    write(this.#file(incident.id, "incident.json"), incident);
  }

  get(id: string): StoredIncident | undefined {
    return read<StoredIncident>(this.#file(id, "incident.json"));
  }

  // Oldest first.
  list(): StoredIncident[] {
    return readdirSync(this.dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => this.get(entry.name))
      .filter((incident) => incident !== undefined)
      .sort((a, b) => a.openedAt.localeCompare(b.openedAt));
  }

  // Record a person's answer. The loop acts on it at its next check.
  decide(id: string, answer: Decision["answer"], now = new Date()): void {
    const incident = this.get(id);
    if (!incident) throw new Error(`There's no incident called ${id}.`);
    if (incident.state !== "waiting_for_approval") {
      throw new Error(`Incident ${id} isn't waiting for an answer. It's ${incident.state}.`);
    }
    const decision: Decision = { answer, attempt: incident.attempts, at: now.toISOString() };
    write(this.#file(id, "decision.json"), decision);
  }

  decision(id: string): Decision | undefined {
    return read<Decision>(this.#file(id, "decision.json"));
  }

  // When each project was last checked, so old log lines aren't read twice.
  lastChecked(project: string): Date | undefined {
    const at = read<Record<string, string>>(join(this.dir, "checked.json"))?.[project];
    return at ? new Date(at) : undefined;
  }

  setLastChecked(project: string, at: Date): void {
    const file = join(this.dir, "checked.json");
    write(file, { ...read<Record<string, string>>(file), [project]: at.toISOString() });
  }

  #file(id: string, name: string): string {
    // Ids come from the command line too, so keep them inside the data folder.
    if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error(`That isn't an incident id: ${id}`);
    return join(this.dir, id, name);
  }
}

function read<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// Write beside the file and rename, so a crash never leaves half a file.
function write(file: string, value: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}
