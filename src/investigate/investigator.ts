// The real Investigator. Makes a throwaway copy of the repo, writes the
// collected evidence into it, registers it temporarily with T3 Code, runs Claude
// via `t3 thread start` with a Diagnosis-shaped JSON Schema, brings the fix
// branch back, verifies it before trusting it, and removes the temporary T3
// project and copy. Claude runs behind the barrier (see src/barrier/).
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyRepo } from "../barrier/copy.ts";
import { barrier as realBarrier, PROVIDER, type Barrier } from "../barrier/setup.ts";
import { isSafeBranch } from "../rules.ts";
import type { Diagnosis, Incident, Investigator, Project } from "../types.ts";
import { fetchMain } from "../vercel/git.ts";
import { buildEvidence, buildPrompt, collectRecentCommits, EVIDENCE_FILENAME } from "./prompt.ts";
import { DIAGNOSIS_SCHEMA, parseDiagnosisOutput } from "./schema.ts";
import { verifyFixBranch } from "./verify.ts";

// Stop after 30 minutes: nothing else is watched meanwhile, and Vercel only keeps logs for an hour.
export const DEFAULT_INVESTIGATE_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_CLAUDE_PROVIDER = PROVIDER;
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-6";

const T3_ADMIN_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

class InvestigationTimeoutError extends Error {
  readonly timedOut = true;
}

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
  barrier?: Barrier; // a stand-in for tests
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
        reject(new InvestigationTimeoutError(`Investigation timed out after ${formatDuration(options.timeoutMs)}.`));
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
  const provider = options.provider ?? DEFAULT_CLAUDE_PROVIDER;
  const model = options.model ?? DEFAULT_CLAUDE_MODEL;
  const barrier = options.barrier ?? realBarrier;

  if (!provider.trim()) throw new Error("Investigator option 'provider' must be non-empty.");
  if (!model.trim()) throw new Error("Investigator option 'model' must be non-empty.");

  const resolvedOptions: ResolvedOptions = {
    provider: provider.trim(),
    model: model.trim(),
    modelOptions: options.modelOptions ?? [],
    baseDir: options.baseDir,
    recentCommitLimit: options.recentCommitLimit,
  };

  return {
    async investigate(project: Project, incident: Incident): Promise<Diagnosis> {
      const git = (...args: string[]): string =>
        execFileSync("git", ["-C", project.path, ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

      // Start from what the site is deployed from, not from whatever is checked out.
      const baseCommit = git("rev-parse", "--verify", `${fetchMain(project.path).ref}^{commit}`).trim();
      assertNoAnswers(project.path, baseCommit);
      barrier.ready(resolvedOptions.provider, resolvedOptions.baseDir);
      const suggestedBranch = pickFixBranch(project.path, incident);
      // Resolve symlinks (e.g. /tmp -> /private/tmp on macOS) so T3 sees the exact same path everywhere.
      const folder = realpathSync(mkdtempSync(join(tmpdir(), "incident-investigate-")));
      const worktreeDir = join(folder, "repo"); // the copy Claude works in
      const schemaDir = realpathSync(mkdtempSync(join(tmpdir(), "incident-schema-")));

      let fetchedBranch: string | undefined;
      let keepBranch = false;
      let projectRegistered = false;
      let timedOut = false;
      let timeoutMessage = "";
      let cancelError: string | undefined;

      try {
        mkdirSync(worktreeDir);
        copyRepo(project.path, baseCommit, worktreeDir, suggestedBranch);

        const recentCommits = collectRecentCommits(project.path, resolvedOptions.recentCommitLimit, baseCommit);
        const evidence = buildEvidence(project, incident, recentCommits);
        writeNewFileNoFollow(join(worktreeDir, EVIDENCE_FILENAME), JSON.stringify(evidence, null, 2));

        const schemaFile = join(schemaDir, "diagnosis.schema.json");
        writeNewFileNoFollow(schemaFile, JSON.stringify(DIAGNOSIS_SCHEMA, null, 2));

        // Register the throwaway copy as a T3 project so `t3 thread start` can
        // resolve it even though it lives outside the user's main checkout.
        const addResult = await run(t3Command, buildProjectAddArgs(incident, worktreeDir, resolvedOptions), {
          cwd: worktreeDir,
          stdin: "",
          timeoutMs: T3_ADMIN_TIMEOUT_MS,
        });
        if (addResult.exitCode !== 0) {
          throw cliFailure("t3 project add", addResult);
        }
        projectRegistered = true;

        const prompt = buildPrompt(project, incident, suggestedBranch, EVIDENCE_FILENAME);
        const startArgs = buildT3Args(incident, worktreeDir, schemaFile, resolvedOptions);

        let result: CommandResult;
        try {
          result = await run(t3Command, startArgs, {
            cwd: worktreeDir,
            stdin: prompt,
            timeoutMs,
          });
        } catch (error) {
          if (isTimeoutError(error)) {
            timedOut = true;
            timeoutMessage = error.message;
          }
          throw error;
        }

        if (result.exitCode === 2) {
          throw new Error("Investigation stopped to ask a question (t3 exited with code 2).");
        }
        if (result.exitCode !== 0) {
          throw cliFailure("t3 thread start", result);
        }

        barrier.held(folder);
        const diagnosis = parseDiagnosisOutput(result.stdout);

        if (diagnosis.outcome === "fixed") {
          fetchedBranch = fetchFix(project.path, worktreeDir, diagnosis.branch!);
          verifyFixBranch(project.path, baseCommit, fetchedBranch, EVIDENCE_FILENAME);
          keepBranch = true;
        }

        return diagnosis;
      } finally {
        rmSync(schemaDir, { recursive: true, force: true });

        let projectRemoved = !projectRegistered;
        if (projectRegistered) {
          // Removing the temporary project with --force also stops and deletes its
          // server-side thread so cleanup never removes files under a live agent.
          try {
            const removeResult = await run(t3Command, buildProjectRemoveArgs(worktreeDir, resolvedOptions), {
              cwd: project.path,
              stdin: "",
              timeoutMs: T3_ADMIN_TIMEOUT_MS,
            });
            if (removeResult.exitCode === 0) {
              projectRemoved = true;
            } else {
              cancelError = cliFailure("t3 project remove", removeResult).message;
            }
          } catch (error) {
            cancelError = error instanceof Error ? error.message : String(error);
          }
        }

        // If the investigation timed out and we could not remove the T3 project/thread,
        // leave the copy in place rather than deleting files under a still-running agent.
        if (timedOut && !projectRemoved) {
          throw new Error(
            `${timeoutMessage} Could not cancel the T3 thread (${cancelError ?? "unknown error"}), so the copy at ${worktreeDir} was left in place.`,
          );
        }

        rmSync(folder, { recursive: true, force: true });

        if (fetchedBranch && !keepBranch) git("branch", "-D", fetchedBranch);
      }
    },
  };
}

export const investigator: Investigator = createInvestigator();

type ResolvedOptions = {
  provider: string;
  model: string;
  modelOptions: string[];
  baseDir?: string;
  recentCommitLimit?: number;
};

// The sandbox can't hide what's in the repo's own history, so a repo holding the
// practice shop's answers isn't investigated at all.
function assertNoAnswers(repoPath: string, commit: string): void {
  const found = execFileSync("git", [
    "-C", repoPath, "log", "-1", "--format=%H", commit, "--",
    ":(glob)**/practice-app/ANSWERS.md", ":(glob)**/scripts/breaks.ts",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (found.trim()) {
    throw new Error("This repo holds the practice shop's answers, so Claude wasn't started. Make a clean copy with `npm run copy-shop`.");
  }
}

// Brings Claude's branch from its copy into the real repo. Fetching from a repo
// runs nothing in it, and an existing branch is never overwritten.
function fetchFix(repoPath: string, copy: string, branch: string): string {
  if (!isSafeBranch(branch)) throw new Error(`Refused fix branch "${branch}": not a safe fix branch name.`);
  if (branchExists(repoPath, branch)) throw new Error(`Refused fix branch "${branch}": it already exists.`);
  const ref = `refs/heads/${branch}`;
  try {
    execFileSync("git", ["-C", repoPath, "fetch", "-q", "--no-tags", copy, `${ref}:${ref}`], { stdio: "pipe" });
  } catch {
    throw new Error(`Fix branch "${branch}" does not exist.`);
  }
  return branch;
}

// Creates a new file exclusively without following symlinks so a tracked symlink
// in the repo can never redirect writes outside the worktree.
function writeNewFileNoFollow(filePath: string, content: string): void {
  let fd: number;
  try {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(filePath, flags, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ELOOP") {
      throw new Error(`Refused to write ${filePath}: path already exists or is a symlink.`);
    }
    throw error;
  }
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

function buildProjectAddArgs(
  incident: Incident,
  worktreeDir: string,
  options: ResolvedOptions,
): string[] {
  const attempt = Math.max(1, incident.attempts);
  const args = ["project", "add", "--title", `Investigate ${incident.id} (attempt ${attempt})`];
  if (options.baseDir) {
    args.push("--base-dir", options.baseDir);
  }
  args.push(worktreeDir);
  return args;
}

function buildProjectRemoveArgs(worktreeDir: string, options: ResolvedOptions): string[] {
  const args = ["project", "remove", "--force"];
  if (options.baseDir) {
    args.push("--base-dir", options.baseDir);
  }
  args.push(worktreeDir);
  return args;
}

function buildT3Args(
  incident: Incident,
  worktreeDir: string,
  schemaFile: string,
  options: ResolvedOptions,
): string[] {
  const attempt = Math.max(1, incident.attempts);
  const args = [
    "thread",
    "start",
    "--title",
    `Investigate ${incident.id} (attempt ${attempt})`,
    "--provider",
    options.provider,
    "--model",
    options.model,
    "--output-schema",
    schemaFile,
    "--wait",
    "--json",
  ];

  for (const opt of options.modelOptions) {
    args.push("--option", opt);
  }
  if (options.baseDir) {
    args.push("--base-dir", options.baseDir);
  }

  // Pass "-" so the prompt is read from stdin instead of command-line arguments.
  args.push(worktreeDir, "-");
  return args;
}

function cliFailure(label: string, result: CommandResult): Error {
  const detail = (result.stderr || result.stdout).trim().slice(0, 300);
  return new Error(`${label} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
}

function isTimeoutError(error: unknown): error is Error {
  return error instanceof InvestigationTimeoutError || (error instanceof Error && /timed out/i.test(error.message));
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
