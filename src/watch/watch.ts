// Turns Vercel deployments, runtime error logs, and page checks into Signals.
// Contract: empty list means healthy; throw if we couldn't look, so a partial
// failure is never mistaken for health.
import type { Watch } from "../loop.ts";
import { liveNow } from "../rules.ts";
import type { Deployment, LogLine, PageCheck, Project, Signal } from "../types.ts";
import { deployFailedKey, errorKey, normalizePath, pageDownKey, pickBuildError, stripAnsi } from "./keys.ts";
import type { VercelReader } from "./vercel.ts";

export const PAGE_RETRY_DELAY_MS = 60_000;
const SUMMARY_DETAIL_CHARS = 120;

export type WatchDeps = {
  vercel: VercelReader;
  pages: PageCheck;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  pageRetryDelayMs?: number;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createWatch(deps: WatchDeps): Watch {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => new Date());
  const retryDelayMs = deps.pageRetryDelayMs ?? PAGE_RETRY_DELAY_MS;

  return async (project: Project, since: Date): Promise<Signal[]> => {
    // Run every check together: if any Vercel call or page check throws,
    // Promise.all rejects so partial failures are never reported as healthy.
    const [deployments, errorLogs, firstPageChecks] = await Promise.all([
      deps.vercel.deployments(project),
      deps.vercel.errorLogs(project, since),
      checkPages(deps.pages, project.url, project.pages),
    ]);

    const production = deployments.filter((d) => d.target === "production");
    const latestProd = production[0];
    const liveProd = liveNow(deployments);

    const signals: Signal[] = [];

    // 1. Failed latest production deployment.
    if (latestProd?.state === "failed") {
      const buildLogs = await deps.vercel.buildLogs(project, latestProd.id);
      signals.push(buildDeployFailedSignal(project, latestProd, buildLogs, now()));
    }

    // 2. Runtime error logs, grouped by problem key.
    const errorSignals = groupErrorSignals(project, errorLogs, liveProd, now());
    signals.push(...errorSignals);

    // 3. Pages that fail twice, a minute apart. One wait covers all failing pages.
    const failingPages = firstPageChecks.filter((entry) => !entry.result.ok).map((entry) => entry.page);
    if (failingPages.length > 0) {
      await sleep(retryDelayMs);
      const secondPageChecks = await checkPages(deps.pages, project.url, failingPages);
      const confirmedAt = now().toISOString();
      for (const { page, result } of secondPageChecks) {
        if (result.ok) continue;
        const signal: Signal = {
          project: project.name,
          kind: "page_down",
          key: pageDownKey(page),
          summary: `${page} isn't loading (${oneLine(result.detail)})`,
          seenAt: confirmedAt,
          logs: [],
        };
        if (liveProd) signal.deploymentId = liveProd.id;
        signals.push(signal);
      }
    }

    return signals;
  };
}

async function checkPages(
  pages: PageCheck,
  baseUrl: string,
  paths: string[],
): Promise<{ page: string; result: Awaited<ReturnType<PageCheck["load"]>> }[]> {
  return Promise.all(
    paths.map(async (page) => {
      const url = new URL(page, baseUrl).href;
      const result = await pages.load(url);
      return { page, result };
    }),
  );
}

function buildDeployFailedSignal(
  project: Project,
  deployment: Deployment,
  logs: LogLine[],
  seenAt: Date,
): Signal {
  const errorLine = pickBuildError(logs);
  const summary = errorLine
    ? `Production build failed: ${oneLine(errorLine)}`
    : "Production deployment failed";
  return {
    project: project.name,
    kind: "deploy_failed",
    key: deployFailedKey(logs, deployment.id),
    summary,
    deploymentId: deployment.id,
    seenAt: seenAt.toISOString(),
    logs,
  };
}

function groupErrorSignals(
  project: Project,
  logs: LogLine[],
  liveProd: Deployment | undefined,
  seenAt: Date,
): Signal[] {
  const groups = new Map<string, LogLine[]>();
  for (const line of logs) {
    const key = errorKey(line);
    const list = groups.get(key);
    if (list) list.push(line);
    else groups.set(key, [line]);
  }

  const signals: Signal[] = [];
  for (const [key, group] of groups) {
    const newest = group.at(-1)!;
    // Prefer the newest log's deployment id so a fix that's still broken is
    // attributed to the newly shipped deployment, not the old one.
    const deploymentId =
      group.findLast((line) => line.deploymentId.length > 0)?.deploymentId ?? liveProd?.id;
    const path = normalizePath(newest.path);
    const detail = oneLine(newest.message);
    const prefix = group.length > 1 ? `${group.length} errors` : "Error";
    const summary = path ? `${prefix} on ${path}: ${detail}` : `${prefix}: ${detail}`;

    const signal: Signal = {
      project: project.name,
      kind: "errors",
      key,
      summary,
      seenAt: seenAt.toISOString(),
      logs: group,
    };
    if (deploymentId) signal.deploymentId = deploymentId;
    signals.push(signal);
  }
  return signals;
}

function oneLine(text: string): string {
  const clean = stripAnsi(text).replace(/\s+/g, " ").trim();
  if (clean.length <= SUMMARY_DETAIL_CHARS) return clean;
  return `${clean.slice(0, SUMMARY_DETAIL_CHARS - 1)}…`;
}
