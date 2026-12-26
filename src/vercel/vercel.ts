// The acting half of Vercel (preview, ship, rollBack), paired with the reading
// half from src/watch/. Every action asks src/rules.ts first and refuses if it
// says no. Dry-run mode is on by default and only prints what it would do.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { liveNow, mayPreview, mayRollBack, mayShip } from "../rules.ts";
import type { Store } from "../store.ts";
import type { Deployment, Project, Vercel } from "../types.ts";
import {
  createVercelReader,
  runCommand,
  type CommandResult,
  type RunCommand,
  type VercelReader,
} from "../watch/index.ts";
import { pretendUrl } from "./dry-run.ts";
import {
  fetchMain, mergeAndPush, mergeIntoMain, previewedCommit, rememberPreviewed, withDetachedWorktree,
} from "./git.ts";

export const DEFAULT_DEPLOY_TIMEOUT_MS = 10 * 60_000;
// Slightly above Vercel CLI's own 3m default timeout for rollback and promote.
export const DEFAULT_ACTION_TIMEOUT_MS = 4 * 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;

export type VercelOptions = {
  store: Pick<Store, "list">;
  reader?: VercelReader;
  dryRun?: boolean;
  run?: RunCommand;
  log?: (line: string) => void;
  scope?: string;
  mainBranch?: string;
  deployTimeoutMs?: number;
  actionTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createVercel(options: VercelOptions): Vercel {
  const run = options.run ?? runCommand;
  const scope = options.scope !== undefined ? assertSafeArg(options.scope, "scope") : undefined;
  const mainBranchOption = options.mainBranch !== undefined ? assertSafeBranchArg(options.mainBranch) : undefined;
  const reader = options.reader ?? createVercelReader({ run, scope });
  // Only an explicit false turns dry run off.
  const dryRun = options.dryRun !== false;
  const log = options.log ?? ((line: string) => console.log(line));
  const deployTimeoutMs = options.deployTimeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS;
  const actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());

  const scopeArgs = (): string[] => (scope ? ["--scope", scope] : []);

  const projectCwd = (project: Project): string | undefined => {
    const dir = project.root ? join(project.path, project.root) : project.path;
    return existsSync(dir) ? dir : undefined;
  };

  return {
    deployments: (project) => reader.deployments(project),
    buildLogs: (project, deploymentId) => reader.buildLogs(project, deploymentId),
    errorLogs: (project, since) => reader.errorLogs(project, since),

    async preview(project: Project, branch: string): Promise<Deployment> {
      const allowed = mayPreview(branch);
      if (!allowed.ok) {
        throw new Error(`Refused to preview "${branch}": ${allowed.reason}.`);
      }

      const targetProject = assertSafeArg(project.vercelProject, "vercelProject");
      const args = [
        "deploy",
        "--project",
        targetProject,
        "--yes",
        "--non-interactive",
        "--json",
        ...scopeArgs(),
      ];

      if (dryRun) {
        log(
          `[dry-run] Would deploy a preview of ${project.name} from branch ${branch}: vercel ${args.join(" ")}`,
        );
        return {
          id: "dry-run-preview",
          url: pretendUrl("preview"),
          state: "ready",
          target: "preview",
          createdAt: now().toISOString(),
          live: false,
        };
      }

      return withDetachedWorktree(project.path, `refs/heads/${branch}`, project.root, async (deployDir, commit) => {
        // The CLI would run such a file here, with your Vercel login, along with
        // whatever it imports from the fix branch.
        const program = ["ts", "mts", "cts", "js", "mjs", "cjs"].map((end) => `vercel.${end}`)
          .find((name) => existsSync(join(deployDir, name)));
        if (program) {
          throw new Error(`Refused to preview "${branch}": ${program} would run on this Mac. Use vercel.json instead.`);
        }
        const result = await run("vercel", args, { cwd: deployDir, timeoutMs: deployTimeoutMs });
        const deployment = parseDeployResult(result, {
          label: "vercel deploy (preview)",
          allowFailedBuild: true,
          commit,
          now,
        });
        if (deployment.target === "production") {
          throw new Error(
            `Expected a preview deployment for ${project.name}, but Vercel deployed ${deployment.id} to production.`,
          );
        }
        rememberPreviewed(project.path, branch, commit);
        return { ...deployment, target: "preview", live: false };
      });
    },

    async ship(project: Project, branch: string): Promise<Deployment> {
      const incidents = options.store.list().filter((i) => i.project === project.name);
      const incident =
        incidents.find((i) => i.state === "shipping" && i.diagnosis?.branch === branch)
        ?? incidents.find((i) => i.state === "shipping");
      const allowed = mayShip(incident, branch);
      if (!allowed.ok) {
        throw new Error(`Refused to ship "${branch}" for ${project.name}: ${allowed.reason}.`);
      }

      const targetProject = assertSafeArg(project.vercelProject, "vercelProject");
      const deployArgs = [
        "deploy",
        "--prod",
        "--project",
        targetProject,
        "--yes",
        "--non-interactive",
        "--json",
        ...scopeArgs(),
      ];

      if (dryRun) {
        const targetBranch = mainBranchOption ?? "the main branch";
        log(
          `[dry-run] Would merge ${branch} into ${targetBranch} for ${project.name} (on the remote's copy, if there's a remote), `
          + `deploy to production (vercel ${deployArgs.join(" ")}), and promote it if it doesn't go live by itself.`,
        );
        return {
          id: "dry-run-ship",
          url: pretendUrl("ship"),
          state: "ready",
          target: "production",
          createdAt: now().toISOString(),
          live: false,
        };
      }

      // What was previewed, not whatever the branch points at by now.
      const approved = previewedCommit(project.path, branch);
      // With a remote, only the approved fix goes on top of what's already there.
      const main = fetchMain(project.path, mainBranchOption);
      const merged = main.remote
        ? mergeAndPush(project.path, approved, branch, main)
        : mergeIntoMain(project.path, approved, branch, main.branch);
      const gitNote = `Merged ${branch} into ${main.branch} (${merged.commit.slice(0, 7)})`
        + (main.remote ? ` and pushed to ${main.remote}` : "");

      // Deploy from a clean detached worktree of the merged main commit so
      // untracked files in project.path never leak into production.
      let deployed: Deployment;
      try {
        deployed = await withDetachedWorktree(project.path, merged.commit, project.root, async (deployDir, commit) => {
          const result = await run("vercel", deployArgs, { cwd: deployDir, timeoutMs: deployTimeoutMs });
          // A failed build is an answer, not an error: the loop tries again.
          return parseDeployResult(result, {
            label: "vercel deploy --prod",
            allowFailedBuild: true,
            commit,
            now,
          });
        });
      } catch (error) {
        throw new Error(`${gitNote}, but deploying to production failed: ${errorMessage(error)}`);
      }

      if (deployed.state === "failed") return { ...deployed, target: "production", live: false };

      // Wait for the build to finish if `vercel deploy --prod` returned while
      // still building, because after a rollback a newly ready build will not
      // go live until we explicitly promote it.
      const { readyDeployment, isLive } = await waitForReadyAndCheckLive(
        reader,
        project,
        deployed,
        gitNote,
        { deployTimeoutMs, pollIntervalMs, sleep },
      );

      if (readyDeployment.state === "failed") return { ...readyDeployment, target: "production", live: false };

      if (isLive) {
        return { ...readyDeployment, target: "production", live: true };
      }

      const deployId = assertSafeDeploymentId(readyDeployment.id);
      const promoteArgs = ["promote", deployId, "--yes", "--non-interactive", ...scopeArgs()];
      let promoteResult: CommandResult;
      try {
        promoteResult = await run("vercel", promoteArgs, {
          cwd: projectCwd(project),
          timeoutMs: actionTimeoutMs,
        });
      } catch (error) {
        throw new Error(
          `${gitNote} and deployed ${readyDeployment.id} (${readyDeployment.url}), `
          + `but promoting it failed: ${errorMessage(error)}`,
        );
      }
      if (promoteResult.exitCode !== 0) {
        throw new Error(
          `${gitNote} and deployed ${readyDeployment.id} (${readyDeployment.url}), `
          + `but promoting it failed: ${cliError(`vercel promote ${deployId}`, promoteResult).message}`,
        );
      }

      try {
        const afterPromote = liveNow(await reader.deployments(project));
        return { ...readyDeployment, target: "production", live: afterPromote?.id === readyDeployment.id };
      } catch (error) {
        throw new Error(
          `${gitNote}, deployed ${readyDeployment.id} (${readyDeployment.url}), and promoted it, `
          + `but checking whether it is live failed: ${errorMessage(error)}`,
        );
      }
    },

    async rollBack(project: Project, to: string): Promise<Deployment> {
      const targetId = assertSafeDeploymentId(to);
      const deployments = await reader.deployments(project);
      const allowed = mayRollBack(project.name, deployments, options.store.list(), now());
      if (!allowed.ok || !allowed.to) {
        throw new Error(`Refused to roll back ${project.name}: ${allowed.reason}.`);
      }
      if (allowed.to !== targetId) {
        throw new Error(
          `Refused to roll back ${project.name} to ${targetId}: rules only allow rolling back to ${allowed.to}.`,
        );
      }

      const args = ["rollback", targetId, "--yes", "--non-interactive", ...scopeArgs()];

      if (dryRun) {
        log(`[dry-run] Would roll back ${project.name} to ${targetId}: vercel ${args.join(" ")}`);
        const existing = deployments.find((d) => d.id === targetId);
        return existing
          ? { ...existing, url: pretendUrl("rollback"), live: false }
          : {
              id: targetId,
              url: pretendUrl("rollback"),
              state: "ready",
              target: "production",
              createdAt: now().toISOString(),
              live: false,
            };
      }

      const result = await run("vercel", args, {
        cwd: projectCwd(project),
        timeoutMs: actionTimeoutMs,
      });
      if (result.exitCode !== 0) {
        // The free plan only rolls back to the newest build before the live one. When
        // our own fix failed, that's the broken release. It lets you promote any older
        // build, which puts the same version live.
        if (!/rollback further than the previous/i.test(result.stderr + result.stdout)) {
          throw cliError(`vercel rollback ${targetId}`, result);
        }
        const promoted = await run("vercel", ["promote", targetId, "--yes", "--non-interactive", ...scopeArgs()], {
          cwd: projectCwd(project),
          timeoutMs: actionTimeoutMs,
        });
        if (promoted.exitCode !== 0) throw cliError(`vercel promote ${targetId}`, promoted);
      }

      const after = await reader.deployments(project);
      const live = liveNow(after);
      if (!live || live.id !== targetId) {
        throw new Error(
          `Rollback to ${targetId} did not make it live (live deployment is ${live?.id ?? "none"}).`,
        );
      }
      return live;
    },
  };
}

async function waitForReadyAndCheckLive(
  reader: VercelReader,
  project: Project,
  deployed: Deployment,
  gitNote: string,
  timing: {
    deployTimeoutMs: number;
    pollIntervalMs: number;
    sleep: (ms: number) => Promise<void>;
  },
): Promise<{ readyDeployment: Deployment; isLive: boolean }> {
  if (deployed.state === "ready") {
    let list: Deployment[];
    try {
      list = await reader.deployments(project);
    } catch (error) {
      throw new Error(
        `${gitNote} and deployed ${deployed.id} (${deployed.url}), `
        + `but checking whether it went live failed: ${errorMessage(error)}`,
      );
    }
    return { readyDeployment: deployed, isLive: liveNow(list)?.id === deployed.id };
  }

  let waitedMs = 0;
  for (;;) {
    let list: Deployment[];
    try {
      list = await reader.deployments(project);
    } catch (error) {
      throw new Error(
        `${gitNote} and deployed ${deployed.id} (${deployed.url}), `
        + `but checking whether it finished building failed: ${errorMessage(error)}`,
      );
    }

    const found = list.find((d) => d.id === deployed.id);
    if (found?.state === "failed") {
      return { readyDeployment: { ...deployed, state: "failed" }, isLive: false };
    }
    if (found?.state === "ready") {
      return {
        readyDeployment: { ...deployed, state: "ready" },
        isLive: liveNow(list)?.id === deployed.id,
      };
    }

    if (waitedMs >= timing.deployTimeoutMs) {
      throw new Error(
        `${gitNote} and deployed ${deployed.id} (${deployed.url}), `
        + `but it was still building after ${formatDuration(timing.deployTimeoutMs)} so it could not be promoted.`,
      );
    }

    const delay = Math.max(0, Math.min(timing.pollIntervalMs, timing.deployTimeoutMs - waitedMs));
    await timing.sleep(delay);
    waitedMs += delay > 0 ? delay : timing.deployTimeoutMs;
  }
}

type ParseDeployOptions = {
  label: string;
  allowFailedBuild: boolean;
  commit: string;
  now: () => Date;
};

// Parses `vercel deploy --json` output in both Vercel CLI 59.5.0's
// non-interactive envelope (`{ status, deployment }`) and flat object form.
function parseDeployResult(result: CommandResult, opts: ParseDeployOptions): Deployment {
  const parsed = tryParseJson(result.stdout);

  if (result.exitCode !== 0) {
    if (opts.allowFailedBuild && parsed) {
      const failed = tryExtractFailedDeployment(parsed, opts.commit, opts.now);
      if (failed) return failed;
    }
    const detail = extractJsonErrorMessage(parsed);
    if (detail) {
      throw new Error(`${opts.label} failed (exit ${result.exitCode}): ${detail}`);
    }
    throw cliError(opts.label, result);
  }

  if (!parsed || !isRecord(parsed)) {
    throw new Error(`Unexpected JSON output from ${opts.label}`);
  }

  if (parsed.status === "error") {
    const msg = nonEmptyString(parsed.message) ?? "deployment failed";
    throw new Error(`${opts.label} reported an error: ${msg}`);
  }

  const raw = isRecord(parsed.deployment) ? parsed.deployment : parsed;
  const deployment = toDeployment(raw, opts.label, opts.commit, opts.now);
  if (deployment.state === "failed" && !opts.allowFailedBuild) {
    const errMsg = extractJsonErrorMessage(parsed) ?? `build failed (${deployment.id})`;
    throw new Error(`${opts.label} failed: ${errMsg}`);
  }
  return deployment;
}

function tryExtractFailedDeployment(
  parsed: unknown,
  commit: string,
  now: () => Date,
): Deployment | undefined {
  if (!isRecord(parsed)) return undefined;
  const raw = isRecord(parsed.deployment) ? parsed.deployment : parsed;
  const id = nonEmptyString(raw.id) ?? nonEmptyString(raw.uid);
  const rawUrl = nonEmptyString(raw.url);
  if (!id || !rawUrl) return undefined;

  const rawState = nonEmptyString(raw.readyState) ?? nonEmptyString(raw.state);
  const hasErrorObj = isRecord(raw.error);
  const isBuildError =
    rawState?.toUpperCase() === "ERROR"
    || rawState?.toUpperCase() === "CANCELED"
    || (rawState?.toUpperCase().endsWith("_ERROR") ?? false)
    || hasErrorObj
    || parsed.reason === "checks_failed"
    || parsed.reason === "deployment_canceled";
  if (!isBuildError) return undefined;

  return {
    id,
    url: normalizeUrl(rawUrl),
    state: "failed",
    target: raw.target === "production" ? "production" : "preview",
    createdAt: optionalIsoTime(raw.createdAt ?? raw.created, now),
    commit,
    live: false,
  };
}

function toDeployment(
  raw: Record<string, unknown>,
  label: string,
  commit: string,
  now: () => Date,
): Deployment {
  const id = nonEmptyString(raw.id) ?? nonEmptyString(raw.uid);
  if (!id) throw new Error(`Unexpected ${label} JSON: missing deployment id`);

  const rawUrl = nonEmptyString(raw.url);
  if (!rawUrl) throw new Error(`Unexpected ${label} JSON: missing deployment url`);

  const state = mapDeployState(nonEmptyString(raw.readyState) ?? nonEmptyString(raw.state), label);
  const target: Deployment["target"] = raw.target === "production" ? "production" : "preview";
  const createdAt = optionalIsoTime(raw.createdAt ?? raw.created, now);

  const deployment: Deployment = {
    id,
    url: normalizeUrl(rawUrl),
    state,
    target,
    createdAt,
    commit,
    live: false,
  };
  if (isRecord(raw.meta)) {
    const metaCommit = nonEmptyString(raw.meta.githubCommitSha) ?? nonEmptyString(raw.meta.gitCommitSha);
    const metaMessage = nonEmptyString(raw.meta.githubCommitMessage) ?? nonEmptyString(raw.meta.gitCommitMessage);
    if (metaCommit) deployment.commit = metaCommit;
    if (metaMessage) deployment.message = metaMessage.trim();
  }
  return deployment;
}

function mapDeployState(rawState: string | undefined, label: string): Deployment["state"] {
  const upper = rawState?.toUpperCase();
  switch (upper) {
    case "READY":
      return "ready";
    case "BUILDING":
    case "INITIALIZING":
    case "QUEUED":
    case "DEPLOYING":
    case "ANALYZING":
      return "building";
    case "ERROR":
    case "CANCELED":
      return "failed";
    default:
      if (upper && upper.endsWith("_ERROR")) return "failed";
      throw new Error(`Unexpected ${label} JSON: unknown state "${rawState ?? ""}"`);
  }
}

function extractJsonErrorMessage(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined;
  const direct = nonEmptyString(parsed.message);
  if (direct) return direct.slice(0, 300);
  if (isRecord(parsed.error)) {
    const nested = nonEmptyString(parsed.error.message);
    if (nested) return nested.slice(0, 300);
  }
  if (isRecord(parsed.deployment) && isRecord(parsed.deployment.error)) {
    const nested = nonEmptyString(parsed.deployment.error.message);
    if (nested) return nested.slice(0, 300);
  }
  return undefined;
}

function assertSafeArg(value: string, label: string): string {
  if (!value || value.startsWith("-") || /[\s\0]/.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return value;
}

function assertSafeBranchArg(value: string): string {
  const safe = assertSafeArg(value, "mainBranch");
  if (safe.includes("..")) {
    throw new Error(`Invalid mainBranch: "${value}"`);
  }
  return safe;
}

function assertSafeDeploymentId(value: string): string {
  const safe = assertSafeArg(value, "deploymentId");
  // `vercel rollback status` and `vercel promote status` are status subcommands, not deployment IDs.
  if (safe === "status") {
    throw new Error(`Invalid deploymentId: "${value}"`);
  }
  return safe;
}

function cliError(label: string, result: CommandResult): Error {
  const detail = (result.stderr || result.stdout).trim().slice(0, 300);
  return new Error(`${label} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function formatDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  if (ms >= 1_000 && ms % 1_000 === 0) {
    return `${ms / 1_000}s`;
  }
  return `${ms}ms`;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function optionalIsoTime(value: unknown, now: () => Date): string {
  if (typeof value === "number" || typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return now().toISOString();
}

function normalizeUrl(rawUrl: string): string {
  return /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
