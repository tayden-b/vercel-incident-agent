// One scored run: make the mistake, let the real loop deal with it, and write
// down what it did. Stops where the loop would wait for a person.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tick, type RunChecks } from "../../src/loop.ts";
import { Store } from "../../src/store.ts";
import { createWords } from "../../src/tell/index.ts";
import type { Deployment, Investigator, LogLine, PageCheck, Project, Vercel } from "../../src/types.ts";
import { createWatch } from "../../src/watch/index.ts";
import type { Mistake } from "./mistakes.ts";
import { git, makeRepo } from "./repo.ts";
import type { MakeShop, Server } from "./shop.ts";

export type Parts = {
  shop: MakeShop;
  investigator: Investigator;
  runChecks: RunChecks;
  pages: PageCheck;
};

export type Result = {
  mistake: string;
  at: string;
  cause: string;                // empty if it never found one
  causeRight: boolean;          // first guessed from keywords; correct it after reading
  readByPerson: boolean;
  outcome: string;              // the diagnosis: fixed, needs_person, not_a_problem or none
  endedAs: string;              // where the incident stopped
  rolledBack: boolean;
  fixWorks?: boolean;           // asked of the preview, when there's a fix to ask about
  right: boolean;               // ended the way ANSWERS.md says it should
  needlessRollback: boolean;
  seconds: number;              // from the first look to the answer
  attempts: number;
  forPerson?: string;
  changes?: string;
  diff?: string;
  timeline: string[];
};

export async function scoreOnce(mistake: Mistake, parts: Parts): Promise<Result> {
  // Neither folder is named after the mistake: the investigator can see the path.
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "incident-score-")));
  const repo = join(folder, "repo");
  let shop;
  try {
    makeRepo(repo, mistake.name, mistake.commit);
    shop = await parts.shop(repo, !["payments-down", "coincidence"].includes(mistake.name));
    return await handle(mistake, parts, shop, repo, join(folder, "data"));
  } finally {
    shop?.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

async function handle(
  mistake: Mistake, parts: Parts, shop: Awaited<ReturnType<MakeShop>>, repo: string, dataDir: string,
): Promise<Result> {
  // Set the scene. A failed build leaves the version before it serving visitors.
  const releasedAt = new Date(Date.now() - (mistake.deploy === "old" ? 3 * 24 * 60 : 1) * 60_000).toISOString();
  const earlierAt = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
  let buildLog: string[] = [];
  let live: Server;
  if (mistake.buildFails) {
    const broken = await shop.deploy("main");
    if ("server" in broken) throw new Error(`The ${mistake.name} mistake didn't stop the build.`);
    buildLog = broken.buildLog;
    live = await started(shop, "main~1");
  } else {
    live = await started(shop, "main");
    if (!(await mistake.show!(live))) throw new Error(`The ${mistake.name} mistake didn't show up.`);
  }

  const deployment = (id: string, createdAt: string, extra: Partial<Deployment> = {}): Deployment =>
    ({ id, url: live.url, state: "ready", target: "production", createdAt, live: false, ...extra });
  const releases = mistake.buildFails
    ? [deployment("release", releasedAt, { state: "failed" }), deployment("earlier", earlierAt, { live: true })]
    : [deployment("release", releasedAt, { live: true }), deployment("earlier", earlierAt)];

  const line = (message: string, at: string, path?: string): LogLine =>
    ({ at, level: "error", message, path, deploymentId: "release" });
  let preview: Server | undefined;
  let rolledBack = false;
  const vercel: Vercel = {
    deployments: async () => structuredClone(releases),
    buildLogs: async () => buildLog.map((message) => line(message, releasedAt)),
    errorLogs: async (_p, since) => live.errors()
      .filter((l) => l.at >= since.toISOString())
      .map((l) => line(l.message, l.at, l.path)),
    async preview(_p, branch) {
      const built = await shop.deploy(`refs/heads/${branch}`);
      const made = deployment("preview", new Date().toISOString(), { target: "preview" });
      if (!("server" in built)) return { ...made, state: "failed" };
      preview = built.server;
      return { ...made, url: preview.url };
    },
    ship: async () => { throw new Error("Scoring never ships."); },
    async rollBack(_p, to) {
      for (const d of releases) d.live = d.id === to;
      rolledBack = true;
      return structuredClone(releases.find((d) => d.live)!);
    },
  };

  const project: Project = {
    name: "practice-shop",
    path: repo,
    vercelProject: "practice-shop",
    url: live.url,
    pages: ["/", "/products/amber-oak-mug", "/api/health"],
    checks: ["npm ci", "npm run check"],
  };
  const store = new Store(dataDir);
  const startedAt = Date.now();
  await tick({
    projects: [project],
    store,
    vercel,
    investigator: parts.investigator,
    runChecks: parts.runChecks,
    pages: parts.pages,
    watch: createWatch({ vercel, pages: parts.pages, sleep: async () => {} }),
    messenger: { send: async () => {} },
    words: createWords({ dryRun: false }),
  });
  const seconds = Math.round((Date.now() - startedAt) / 1000);

  // If it couldn't look at all, that's the scoring's fault, not a miss.
  if (!store.lastChecked(project.name)) throw new Error("The loop couldn't check the shop.");
  // The first incident is the one the mistake caused. None means it missed it,
  // which counts against it like any other miss.
  const incident = store.list()[0];
  const diagnosis = incident?.diagnosis;
  const state = incident?.state ?? "not noticed";

  const readyToShip = state === "waiting_for_approval" && diagnosis?.outcome === "fixed";
  // A preview that stops answering hasn't been cured.
  const fixWorks = readyToShip && preview && mistake.cured ? await mistake.cured(preview).catch(() => false) : undefined;
  const right = mistake.right === "fix" ? fixWorks === true : state === "needs_person" && diagnosis?.outcome === "needs_person";

  let diff: string | undefined;
  if (diagnosis?.outcome === "fixed" && diagnosis.branch) {
    try {
      diff = git(repo, ["diff", `main..refs/heads/${diagnosis.branch}`]).slice(0, 4000);
    } catch {
      // It named a branch that isn't there.
    }
  }

  return {
    mistake: mistake.name,
    at: new Date(startedAt).toISOString(),
    cause: diagnosis?.cause ?? "",
    causeRight: diagnosis ? mistake.causeMatches(diagnosis.cause) : false,
    readByPerson: !diagnosis, // no cause, nothing to read
    outcome: diagnosis?.outcome ?? "none",
    endedAs: state,
    rolledBack,
    fixWorks,
    right,
    needlessRollback: rolledBack && !mistake.rollBack,
    seconds,
    attempts: incident?.attempts ?? 0,
    forPerson: diagnosis?.forPerson,
    changes: diagnosis?.changes,
    diff,
    timeline: incident?.timeline.map((entry) => entry.text) ?? [],
  };
}

async function started(shop: Awaited<ReturnType<MakeShop>>, ref: string): Promise<Server> {
  const deployed = await shop.deploy(ref);
  if (!("server" in deployed)) throw new Error(`The shop didn't build: ${deployed.buildLog.slice(-5).join(" ")}`);
  return deployed.server;
}
