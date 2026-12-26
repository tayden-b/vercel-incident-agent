// The reading half of Vercel (deployments, buildLogs, errorLogs), using the
// Vercel CLI's JSON output. Job 2C (src/vercel/) owns the write side and can
// compose this into a full Vercel implementation.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Deployment, LogLine, Project, Vercel } from "../types.ts";
import { stripAnsi } from "./keys.ts";

export type VercelReader = Pick<Vercel, "deployments" | "buildLogs" | "errorLogs">;

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type RunCommand = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<CommandResult>;

export type VercelReaderOptions = {
  run?: RunCommand;
  timeoutMs?: number;
  scope?: string;
  maxLineChars?: number;
  maxBuildLogLines?: number;
  maxErrorLogLines?: number;
};

export const DEFAULT_CLI_TIMEOUT_MS = 30_000;
export const MAX_LINE_CHARS = 2_000;
export const MAX_BUILD_LOG_LINES = 200;
export const MAX_ERROR_LOG_LINES = 200;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const TRUNCATED_SUFFIX = "… [truncated]";

// Runs a CLI command directly (no shell interpolation) with a hard timeout.
export const runCommand: RunCommand = (command, args, options = {}) => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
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
          child.kill("SIGKILL");
          fail(new Error(`${command} ${args[0] ?? ""} produced too much output`));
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

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      // Force-kill if it ignores SIGTERM.
      killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 1_000);
      killTimer.unref();
    }, timeoutMs);

    child.on("error", (error) => {
      fail(new Error(`Could not run ${command}: ${error.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(new Error(`${command} ${args[0] ?? ""} timed out after ${timeoutMs}ms`));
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

export function createVercelReader(options: VercelReaderOptions = {}): VercelReader {
  const run = options.run ?? runCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const scope = options.scope;
  const maxLineChars = options.maxLineChars ?? MAX_LINE_CHARS;
  const maxBuildLogLines = options.maxBuildLogLines ?? MAX_BUILD_LOG_LINES;
  const maxErrorLogLines = options.maxErrorLogLines ?? MAX_ERROR_LOG_LINES;

  const scopeArgs = (): string[] => (scope ? ["--scope", assertSafeArg(scope, "scope")] : []);

  const projectCwd = (project: Project): string | undefined => {
    const dir = project.root ? join(project.path, project.root) : project.path;
    // Only set cwd when the folder exists on disk; the CLI gets the project name
    // explicitly, so unlinked worktrees and fake paths still work.
    return existsSync(dir) ? dir : undefined;
  };

  const api = async (project: Project, path: string): Promise<string> => {
    const args = ["api", path, "--raw", "--non-interactive", ...scopeArgs()];
    const result = await run("vercel", args, { cwd: projectCwd(project), timeoutMs });
    if (result.exitCode !== 0) throw cliError(`vercel api ${path.split("?")[0]}`, result);
    return result.stdout;
  };

  return {
    async deployments(project: Project): Promise<Deployment[]> {
      const targetProject = assertSafeArg(project.vercelProject, "vercelProject");
      // Not `vercel list`: CLI 59.5.0 prints only an `id` field there, and the API
      // names it `uid`. Production only, asked of the server, so a busy day of
      // previews can't push a failed release off the page. Nothing reads previews
      // from this list.
      const query = `projectId=${encodeURIComponent(targetProject)}&target=production&limit=100`;
      const host = assertSafeArg(new URL(project.url).host, "url");
      const [list, live] = await Promise.all([
        api(project, `/v7/deployments?${query}`),
        // What the production address points at. After a rollback that isn't the newest build.
        api(project, `/v13/deployments/${host}`),
      ]);
      return parseDeploymentsOutput(list, live);
    },

    async buildLogs(project: Project, deploymentId: string): Promise<LogLine[]> {
      const id = assertSafeArg(deploymentId, "deploymentId");
      const args = ["inspect", id, "--logs", "--json", "--non-interactive", ...scopeArgs()];
      const result = await run("vercel", args, { cwd: projectCwd(project), timeoutMs });

      // Vercel CLI exits with code 1 when inspecting a deployment whose state is
      // ERROR or CANCELED, even after writing the JSON build logs to stdout.
      const readFailed = /failed to read build logs/i.test(result.stderr);
      if (readFailed) {
        throw cliError("vercel inspect --logs", result);
      }
      if (result.exitCode !== 0) {
        if (result.exitCode === 1 && result.stdout.trimStart().startsWith("[")) {
          // Expected exit code for failed deployments; validate stdout below.
        } else {
          throw cliError("vercel inspect --logs", result);
        }
      }
      return parseBuildLogsOutput(result.stdout, id, maxLineChars, maxBuildLogLines);
    },

    async errorLogs(project: Project, since: Date): Promise<LogLine[]> {
      if (Number.isNaN(since.getTime())) {
        throw new Error("Invalid 'since' date for errorLogs");
      }
      const targetProject = assertSafeArg(project.vercelProject, "vercelProject");
      const read = async (...filter: string[]): Promise<string> => {
        const args = [
          "logs",
          "--project",
          targetProject,
          "--environment",
          "production",
          ...filter,
          "--since",
          since.toISOString(),
          "--json",
          "--non-interactive",
          ...scopeArgs(),
        ];
        const result = await run("vercel", args, { cwd: projectCwd(project), timeoutMs });
        if (result.exitCode !== 0) throw cliError("vercel logs", result);
        return result.stdout;
      };
      // Asked twice because Vercel logs a function that can't even start as "info",
      // so only its 500 gives it away.
      const [byLevel, byStatus] = await Promise.all([
        read("--level", "error", "--level", "fatal"),
        read("--status-code", "5xx"),
      ]);
      return parseErrorLogsOutput([byLevel, byStatus], since, maxLineChars, maxErrorLogLines);
    },
  };
}

function assertSafeArg(value: string, label: string): string {
  if (!value || value.startsWith("-") || /[\s\0]/.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return value;
}

function cliError(label: string, result: CommandResult): Error {
  const detail = (result.stderr || result.stdout).trim().slice(0, 300);
  const suffix = detail ? `: ${detail}` : "";
  return new Error(`${label} failed (exit ${result.exitCode})${suffix}`);
}

function parseDeploymentsOutput(stdout: string, liveStdout: string): Deployment[] {
  const parsed = parseJson(stdout, "vercel api deployments");
  if (!isRecord(parsed) || !Array.isArray(parsed.deployments)) {
    throw new Error("Unexpected deployments JSON: expected an object with a deployments array");
  }

  const deployments = parsed.deployments
    .filter((item) => !neverRuns(item))
    .map((item, index) => parseDeployment(item, index));

  const live = parseDeployment(parseJson(liveStdout, "vercel api live deployment"), "the live deployment");
  // It can be older than everything on the page.
  if (!deployments.some((d) => d.id === live.id)) deployments.push(live);
  for (const d of deployments) d.live = d.id === live.id;

  // Always newest first, even if the CLI output wasn't sorted.
  deployments.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return deployments;
}

// Cancelled or blocked deployments (a skipped build, say) aren't broken builds,
// and one still uploading has no address yet. Leave them all out.
function neverRuns(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const state = String(raw.state ?? raw.readyState).toUpperCase();
  return state === "CANCELED" || state === "BLOCKED" || raw.url === null;
}

function parseDeployment(raw: unknown, which: number | string): Deployment {
  const where = typeof which === "number" ? `deployments[${which}]` : which;
  if (!isRecord(raw)) {
    throw new Error(`Unexpected deployments JSON: ${where} must be an object`);
  }
  const id = nonEmptyString(raw.id) ?? nonEmptyString(raw.uid);
  if (!id) {
    throw new Error(`Unexpected deployments JSON: ${where} is missing id`);
  }
  const rawUrl = nonEmptyString(raw.url);
  if (!rawUrl) {
    throw new Error(`Unexpected deployments JSON: ${where} is missing url`);
  }
  const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const state = mapDeploymentState(nonEmptyString(raw.state) ?? nonEmptyString(raw.readyState), where);
  const target = raw.target === "production" ? "production" : "preview";
  const createdAt = toIsoTime(raw.createdAt ?? raw.created, `${where}.createdAt`);

  const deployment: Deployment = { id, url, state, target, createdAt, live: false };
  if (isRecord(raw.meta)) {
    const commit = firstString(
      raw.meta.githubCommitSha,
      raw.meta.gitlabCommitSha,
      raw.meta.bitbucketCommitSha,
      raw.meta.gitCommitSha,
    );
    const message = firstString(
      raw.meta.githubCommitMessage,
      raw.meta.gitlabCommitMessage,
      raw.meta.bitbucketCommitMessage,
      raw.meta.gitCommitMessage,
    );
    if (commit) deployment.commit = commit;
    if (message) deployment.message = message.trim();
  }
  return deployment;
}

function mapDeploymentState(rawState: string | undefined, where: string): Deployment["state"] {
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
      return "failed";
    default:
      if (upper && upper.endsWith("_ERROR")) return "failed";
      throw new Error(`Unexpected deployments JSON: ${where} has unknown state "${rawState ?? ""}"`);
  }
}

function parseBuildLogsOutput(
  stdout: string,
  deploymentId: string,
  maxLineChars: number,
  maxLines: number,
): LogLine[] {
  const parsed = parseJson(stdout, "vercel inspect --logs");
  if (!Array.isArray(parsed)) {
    throw new Error("Unexpected vercel inspect --logs JSON: expected an array");
  }

  const lines: LogLine[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!isRecord(item)) {
      throw new Error(`Unexpected vercel inspect --logs JSON: entry ${i} must be an object`);
    }
    const payload = isRecord(item.payload) ? item.payload : undefined;
    const rawText = firstString(item.text, payload?.text, item.message);
    if (!rawText) continue;

    const clean = stripAnsi(rawText).replace(/^\n+|\n+$/g, "");
    if (!clean.trim()) continue;

    const rawTime = item.created ?? item.date ?? payload?.date ?? item.timestamp;
    const at = toIsoTime(rawTime, `buildLogs[${i}].created`);
    const level = mapBuildLogLevel(nonEmptyString(item.level), nonEmptyString(item.type));
    const entryDeploymentId = nonEmptyString(item.deploymentId) ?? deploymentId;

    lines.push({
      at,
      level,
      message: truncate(clean, maxLineChars),
      deploymentId: entryDeploymentId,
    });
  }

  // Keep the end of the build, where failures show up.
  return lines.length > maxLines ? lines.slice(-maxLines) : lines;
}

function mapBuildLogLevel(level?: string, type?: string): LogLine["level"] {
  const l = level?.toLowerCase();
  if (l === "error" || l === "fatal") return "error";
  if (l === "warning" || l === "warn") return "warning";
  if (l === "info" || l === "stdout") return "info";

  const t = type?.toLowerCase();
  if (t === "error" || t === "stderr") return "error";
  if (t === "warning" || t === "warn") return "warning";
  return "info";
}

function parseErrorLogsOutput(
  outputs: string[],
  since: Date,
  maxLineChars: number,
  maxLines: number,
): LogLine[] {
  const sinceMs = since.getTime();
  const lines: LogLine[] = [];
  // vercel logs --json writes nothing when zero logs match.
  const rawLines = outputs.flatMap((stdout) => stdout.split(/\r?\n/));
  const seen = new Set<string>(); // both questions can return the same request

  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i]!.trim();
    if (!text) continue;

    const item = parseJson(text, `vercel logs line ${i + 1}`);
    if (!isRecord(item)) {
      throw new Error(`Unexpected vercel logs JSON on line ${i + 1}: expected an object`);
    }
    if (item.type === "deployment_error") {
      throw new Error(`vercel logs reported an error: ${nonEmptyString(item.message) ?? "deployment error"}`);
    }

    const id = nonEmptyString(item.id);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);

    const at = toIsoTime(item.timestamp ?? item.created, `vercel logs line ${i + 1}.timestamp`);
    if (Date.parse(at) < sinceMs) continue;

    const deploymentId = typeof item.deploymentId === "string" ? item.deploymentId : "";
    const path = nonEmptyString(item.requestPath);
    const rawStatus = typeof item.responseStatusCode === "number" ? item.responseStatusCode : 0;
    const status = rawStatus > 0 ? rawStatus : undefined;
    const method = nonEmptyString(item.requestMethod);

    const extracted = extractRequestErrorEntries(item, status, method, path);
    for (const entry of extracted) {
      const line: LogLine = {
        at,
        level: entry.level,
        message: truncate(stripAnsi(entry.message).trim(), maxLineChars),
        deploymentId,
      };
      if (path) line.path = path;
      if (status !== undefined) line.status = status;
      lines.push(line);
    }
  }

  // Oldest first so the earliest error lines are preserved when merged or capped.
  lines.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return lines.length > maxLines ? lines.slice(0, maxLines) : lines;
}

function extractRequestErrorEntries(
  item: Record<string, unknown>,
  status: number | undefined,
  method: string | undefined,
  path: string | undefined,
): { level: LogLine["level"]; message: string }[] {
  // Each request row may carry several inner log entries; pull out the error/fatal ones.
  if (Array.isArray(item.logs) && item.logs.length > 0) {
    const errors: { level: LogLine["level"]; message: string }[] = [];
    for (const sub of item.logs) {
      if (!isRecord(sub)) continue;
      const level = nonEmptyString(sub.level)?.toLowerCase();
      if (level !== "error" && level !== "fatal") continue;
      const msg = nonEmptyString(sub.message);
      if (msg) errors.push({ level: "error", message: msg });
    }
    if (errors.length > 0) return errors;
  }

  const topLevel = nonEmptyString(item.level)?.toLowerCase();
  const isError = topLevel === "error" || topLevel === "fatal" || (status !== undefined && status >= 500);
  if (!isError) return [];

  const topMessage = nonEmptyString(item.message);
  if (topMessage) return [{ level: "error", message: topMessage }];

  const where = [method, path].filter(Boolean).join(" ");
  const fallback = status
    ? `HTTP ${status}${where ? ` on ${where}` : ""}`
    : `Error${where ? ` on ${where}` : ""}`;
  return [{ level: "error", message: fallback }];
}

function parseJson(raw: string, label: string): unknown {
  if (!raw.trim()) {
    throw new Error(`Empty JSON output from ${label}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Malformed JSON from ${label}: ${reason}`);
  }
}

function toIsoTime(value: unknown, label: string): string {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error(`Missing timestamp at ${label}`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp at ${label}: ${String(value)}`);
  }
  return date.toISOString();
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
  return `${text.slice(0, keep)}${TRUNCATED_SUFFIX}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = nonEmptyString(value);
    if (text) return text;
  }
  return undefined;
}
