// The real Investigator. Creates a throwaway git worktree, writes the collected
// evidence into it, runs Claude via `t3 thread start` with a Diagnosis-shaped
// JSON Schema, and verifies the resulting branch before trusting it.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSafeBranch } from "../rules.ts";
import type { Diagnosis, Incident, Investigator, Project } from "../types.ts";
import { buildEvidence, buildPrompt, collectRecentCommits, EVIDENCE_FILENAME } from "./prompt.ts";
import { DIAGNOSIS_SCHEMA, parseDiagnosisOutput } from "./schema.ts";
import { verifyFixBranch } from "./verify.ts";

// Stop after 30 minutes: nothing else is watched meanwhile, and Vercel only keeps logs for an hour.
export const DEFAULT_INVESTIGATE_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type RunT3Command = (
  command: string,
  args: string[],
  options: { cwd: string; stdin: string; timeoutMs: number },
) => Promise<CommandResult>;

export type InvestigatorOptions = {
  run?: RunT3Command;
  t3Command?: string;
  timeoutMs?: number;
  provider?: string;
  model?: string;
  modelOptions?: string[];
  baseDir?: string;
  recentCommitLimit?: number;
};

// Runs the CLI command directly (no shell) in its own process group so a
// timeout cleanly stops the command and anything it started.
export const runT3Command: RunT3Command = (command, args, options) => {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Process already exited.
        }
      }
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const collect = (chunks: Buffer[], isStdout: boolean) => (chunk: Buffer) => {
      if (isStdout) {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_OUTPUT_BYTES) {
          killGroup("SIGKILL");
          fail(new Error(`${command} produced too much output.`));
          return;
        }
      } else {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_OUTPUT_BYTES) return;
      }
      chunks.push(chunk);
    };

    child.stdout.on("data", collect(stdoutChunks, true));
    child.stderr.on("data", collect(stderrChunks, false));
    // Ignore EPIPE if the process exits before reading all of stdin.
    child.stdin.on("error", () => {});
    child.stdin.end(options.stdin);

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null) killGroup("SIGKILL");
      }, 1_000);
      killTimer.unref();
    }, options.timeoutMs);

    child.on("error", (error) => {
      fail(new Error(`Could not run ${command}: ${error.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(new Error(`Investigation timed out after ${formatDuration(options.timeoutMs)}.`));
        return;
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
      });
    });
  });
};

export function createInvestigator(options: InvestigatorOptions = {}): Investigator {
  const run = options.run ?? runT3Command;
  const t3Command = options.t3Command ?? "t3";
  const timeoutMs = options.timeoutMs ?? DEFAULT_INVESTIGATE_TIMEOUT_MS;

  return {
    async investigate(project: Project, incident: Incident): Promise<Diagnosis> {
      const git = (...args: string[]): string =>
        execFileSync("git", ["-C", project.path, ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

      const baseCommit = git("rev-parse", "HEAD").trim();
      const suggestedBranch = pickFixBranch(project.path, incident);
      const worktreeDir = mkdtempSync(join(tmpdir(), "incident-investigate-"));
      const schemaDir = mkdtempSync(join(tmpdir(), "incident-schema-"));
      let keepSuggestedBranch = false;

      try {
        git("worktree", "add", "-b", suggestedBranch, worktreeDir, baseCommit);

        const recentCommits = collectRecentCommits(project.path, options.recentCommitLimit);
        const evidence = buildEvidence(project, incident, recentCommits);
        writeFileSync(join(worktreeDir, EVIDENCE_FILENAME), JSON.stringify(evidence, null, 2));

        const schemaFile = join(schemaDir, "diagnosis.schema.json");
        writeFileSync(schemaFile, JSON.stringify(DIAGNOSIS_SCHEMA, null, 2));

        const prompt = buildPrompt(project, incident, suggestedBranch, EVIDENCE_FILENAME);
        const args = buildT3Args(incident, worktreeDir, schemaFile, options);

        const result = await run(t3Command, args, {
          cwd: worktreeDir,
          stdin: prompt,
          timeoutMs,
        });

        if (result.exitCode === 2) {
          throw new Error("Investigation stopped to ask a question (t3 exited with code 2).");
        }
        if (result.exitCode !== 0) {
          const detail = (result.stderr || result.stdout).trim().slice(0, 300);
          throw new Error(`t3 thread start failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
        }

        const diagnosis = parseDiagnosisOutput(result.stdout);

        if (diagnosis.outcome === "fixed") {
          verifyFixBranch(project.path, baseCommit, diagnosis.branch!, EVIDENCE_FILENAME);
          keepSuggestedBranch = diagnosis.branch === suggestedBranch;
        }

        return diagnosis;
      } finally {
        try {
          git("worktree", "remove", "--force", worktreeDir);
        } catch {
          // Worktree was never added or already removed.
        }
        rmSync(worktreeDir, { recursive: true, force: true });
        rmSync(schemaDir, { recursive: true, force: true });

        if (!keepSuggestedBranch) {
          try {
            git("branch", "-D", suggestedBranch);
          } catch {
            // Branch was never created or already deleted.
          }
        }
      }
    },
  };
}

export const investigator: Investigator = createInvestigator();

function buildT3Args(
  incident: Incident,
  worktreeDir: string,
  schemaFile: string,
  options: InvestigatorOptions,
): string[] {
  const attempt = Math.max(1, incident.attempts);
  const args = [
    "thread",
    "start",
    "--title",
    `Investigate ${incident.id} (attempt ${attempt})`,
    "--output-schema",
    schemaFile,
    "--wait",
    "--json",
  ];

  if (options.baseDir) {
    args.push("--base-dir", options.baseDir);
  }
  if (options.provider && !options.model) {
    throw new Error("Investigator option 'provider' requires 'model'.");
  }
  if ((options.modelOptions?.length ?? 0) > 0 && !(options.provider && options.model)) {
    throw new Error("Investigator option 'modelOptions' requires both 'provider' and 'model'.");
  }
  if (options.provider && options.model) {
    args.push("--provider", options.provider, "--model", options.model);
    for (const opt of options.modelOptions ?? []) {
      args.push("--option", opt);
    }
  } else if (options.model) {
    args.push("--model", options.model);
  }

  // Pass "-" so the prompt is read from stdin instead of command-line arguments.
  args.push(worktreeDir, "-");
  return args;
}

function pickFixBranch(repoPath: string, incident: Incident): string {
  const attempt = Math.max(1, incident.attempts);
  const safeId =
    incident.id
      .replace(/\.{2,}/g, "-")
      .replace(/[^a-z0-9._-]+/gi, "-")
      .replace(/^[.-]+|[.-]+$/g, "") || "incident";
  const base = `fix/${safeId}-${attempt}`;

  if (isSafeBranch(base) && !branchExists(repoPath, base)) {
    return base;
  }

  for (let i = 0; i < 5; i++) {
    const candidate = `${base}-${randomBytes(2).toString("hex")}`;
    if (isSafeBranch(candidate) && !branchExists(repoPath, candidate)) {
      return candidate;
    }
  }
  throw new Error(`Could not pick an unused fix branch name for ${incident.id}.`);
}

function branchExists(repoPath: string, branch: string): boolean {
  try {
    execFileSync("git", ["-C", repoPath, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function formatDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  return `${ms}ms`;
}
