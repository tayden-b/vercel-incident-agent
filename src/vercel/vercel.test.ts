import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Clock, FakeChecks, FakeInvestigator, FakeMessenger, FakePageCheck, FakeWatch } from "../fakes.ts";
import { tick } from "../loop.ts";
import { Store, type StoredIncident } from "../store.ts";
import { formatIncidentDetail } from "../tell/cli.ts";
import { createWords } from "../tell/words.ts";
import type { Deployment, Project, Signal } from "../types.ts";
import { createPageCheck, runCommand, type CommandResult, type RunCommand, type VercelReader } from "../watch/index.ts";
import { detectMainBranch, fetchMain, resolveDeployDir } from "./git.ts";
import { createVercel, isPretend } from "./index.ts";

type Call = { command: string; args: string[]; cwd?: string; timeoutMs?: number };

function mockRunner(handler: (call: Call) => CommandResult | Promise<CommandResult>): {
  run: RunCommand;
  calls: Call[];
} {
  const calls: Call[] = [];
  const run: RunCommand = async (command, args, options) => {
    const call: Call = { command, args, cwd: options?.cwd, timeoutMs: options?.timeoutMs };
    calls.push(call);
    return handler(call);
  };
  return { run, calls };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

type TestRepo = {
  dir: string;
  project: Project;
  cleanup: () => void;
};

// Creates a real temporary Git repository with a main branch and a fix branch.
function createTestRepo(options: {
  mainBranch?: string;
  fixBranch?: string;
  root?: string;
  checkoutBranch?: string;
  conflictOnMain?: boolean;
} = {}): TestRepo {
  const mainBranch = options.mainBranch ?? "main";
  const fixBranch = options.fixBranch ?? "fix/checkout-env";
  const dir = makeTempDir("incident-vercel-repo-");
  const appDir = options.root ? join(dir, options.root) : dir;
  mkdirSync(appDir, { recursive: true });

  git(dir, "init", "-b", mainBranch);
  git(dir, "config", "user.name", "Test Author");
  git(dir, "config", "user.email", "test@example.com");

  writeFileSync(join(appDir, "app.txt"), "version=broken\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "Initial commit");

  git(dir, "checkout", "-b", fixBranch);
  writeFileSync(join(appDir, "app.txt"), "version=fixed\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "Fix checkout setting");

  git(dir, "checkout", mainBranch);
  if (options.conflictOnMain) {
    writeFileSync(join(appDir, "app.txt"), "version=conflicting-change\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "Conflicting commit on main");
  }

  // As if it had been previewed.
  git(dir, "update-ref", `refs/incident-agent/previewed/${fixBranch}`, fixBranch);

  const checkoutBranch = options.checkoutBranch ?? "wip/other-work";
  if (checkoutBranch !== mainBranch) {
    git(dir, "checkout", "-b", checkoutBranch);
  }

  const project: Project = {
    name: "practice-shop",
    path: dir,
    ...(options.root ? { root: options.root } : {}),
    vercelProject: "practice-shop-vc",
    url: "https://shop.example.com",
    pages: ["/", "/api/health"],
    checks: ["npm run check"],
  };

  return {
    dir,
    project,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeStore(incidents: StoredIncident[] = []): { store: Store; cleanup: () => void } {
  const dir = makeTempDir("incident-vercel-store-");
  const store = new Store(dir);
  for (const incident of incidents) store.save(incident);
  return { store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeDeployment(id: string, createdAt: string, extra: Partial<Deployment> = {}): Deployment {
  return {
    id,
    url: `https://${id}.example.com`,
    state: "ready",
    target: "production",
    createdAt,
    live: false,
    ...extra,
  };
}

function approvedIncident(branch = "fix/checkout-env", overrides: Partial<StoredIncident> = {}): StoredIncident {
  return {
    id: "practice-shop-20260101120000-aa11",
    project: "practice-shop",
    openedAt: "2026-01-01T12:00:00.000Z",
    state: "shipping",
    attempts: 1,
    signal: {
      project: "practice-shop",
      kind: "errors",
      key: "errors:/api/checkout:missing",
      summary: "Error on /api/checkout: Missing setting",
      deploymentId: "dpl_bad",
      seenAt: "2026-01-01T12:00:00.000Z",
      logs: [{ at: "2026-01-01T12:00:00.000Z", level: "error", message: "Missing setting", deploymentId: "dpl_bad" }],
    },
    diagnosis: {
      cause: "Checkout read the old setting name.",
      evidence: [{ source: "logs", detail: "Missing setting" }],
      outcome: "fixed",
      branch,
      changes: "Read the renamed setting.",
    },
    previewUrl: "https://preview-1.example.com",
    timeline: [],
    progress: { checked: true, outbox: [] },
    ...overrides,
  };
}

function investigatingIncident(liveId: string, seenAt: string): StoredIncident {
  return {
    id: "practice-shop-20260101120000-bb22",
    project: "practice-shop",
    openedAt: seenAt,
    state: "investigating",
    attempts: 0,
    signal: {
      project: "practice-shop",
      kind: "errors",
      key: "errors:/api/checkout:missing",
      summary: "Error on /api/checkout: Missing setting",
      deploymentId: liveId,
      seenAt,
      logs: [{ at: seenAt, level: "error", message: "Missing setting", deploymentId: liveId }],
    },
    timeline: [],
    progress: { rollback: "started", rolledBackFrom: liveId, outbox: [] },
  };
}

function makeReader(deployments: () => Deployment[]): VercelReader {
  return {
    deployments: async () => structuredClone(deployments()),
    buildLogs: async () => [],
    errorLogs: async () => [],
  };
}

describe("createVercel reading half and dry-run defaults", () => {
  test("delegates deployments, buildLogs, and errorLogs to the reader from src/watch/", async () => {
    const { store, cleanup } = makeStore();
    try {
      const { run, calls } = mockRunner((call) => {
        if (call.args[0] === "api" && call.args[1]!.startsWith("/v7/deployments")) {
          return {
            stdout: JSON.stringify({
              deployments: [
                { uid: "dpl_prod_1", url: "shop-1.example.com", state: "READY", target: "production", created: 1767268800000 },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (call.args[0] === "api" && call.args[1]!.startsWith("/v13/deployments/")) {
          return {
            stdout: JSON.stringify({
              id: "dpl_prod_1",
              url: "shop-1.example.com",
              readyState: "READY",
              target: "production",
              createdAt: 1767268800000,
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (call.args[0] === "inspect") {
          return {
            stdout: JSON.stringify([{ created: 1767268800000, level: "error", text: "Build broke", deploymentId: "dpl_prod_1" }]),
            stderr: "",
            exitCode: 1,
          };
        }
        if (call.args[0] === "logs") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected call: ${call.args.join(" ")}`);
      });

      const vercel = createVercel({ store, run, scope: "example-team" });
      const project: Project = {
        name: "practice-shop",
        path: "/tmp/nonexistent-path-for-reader-test",
        vercelProject: "practice-shop-vc",
        url: "https://shop.example.com",
        pages: ["/"],
        checks: ["npm run check"],
      };

      const list = await vercel.deployments(project);
      assert.equal(list.length, 1);
      assert.equal(list[0]!.id, "dpl_prod_1");
      assert.equal(list[0]!.live, true);

      const buildLogs = await vercel.buildLogs(project, "dpl_prod_1");
      assert.equal(buildLogs[0]!.message, "Build broke");

      const errorLogs = await vercel.errorLogs(project, new Date("2026-01-01T12:00:00.000Z"));
      assert.deepEqual(errorLogs, []);

      const subcommands = new Set(calls.map((c) => c.args[0]));
      assert.deepEqual(subcommands, new Set(["api", "inspect", "logs"]));
      assert.ok(calls.every((c) => c.args.includes("--scope") && c.args.includes("example-team")));
    } finally {
      cleanup();
    }
  });

  test("dry-run is on by default: prints what it would do, runs no mutating CLI calls, and still enforces rules", async () => {
    const clock = new Clock();
    const deployments: Deployment[] = [
      makeDeployment("dpl_new", clock.ago(5), { live: true }),
      makeDeployment("dpl_prev", clock.ago(30)),
    ];
    const { store, cleanup: cleanupStore } = makeStore([
      approvedIncident("fix/checkout-env"),
      investigatingIncident("dpl_new", clock.ago(2)),
    ]);
    const repo = createTestRepo();
    try {
      const mainBefore = git(repo.dir, "rev-parse", "main");
      const logs: string[] = [];
      const { run, calls } = mockRunner(() => {
        throw new Error("Mutating vercel command must not run in dry-run mode");
      });

      // dryRun intentionally omitted to verify it defaults to true.
      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        run,
        log: (line) => logs.push(line),
        now: clock.now,
      });

      const preview = await vercel.preview(repo.project, "fix/checkout-env");
      assert.equal(preview.target, "preview");
      assert.equal(preview.live, false);

      const shipped = await vercel.ship(repo.project, "fix/checkout-env");
      assert.equal(shipped.target, "production");
      assert.equal(shipped.live, false);

      const rolledBack = await vercel.rollBack(repo.project, "dpl_prev");
      assert.equal(rolledBack.id, "dpl_prev");
      assert.equal(rolledBack.live, false);

      assert.equal(calls.length, 0);
      assert.equal(git(repo.dir, "rev-parse", "main"), mainBefore);
      assert.equal(logs.length, 3);
      assert.match(logs[0]!, /\[dry-run\].*preview.*fix\/checkout-env/);
      assert.match(logs[1]!, /\[dry-run\].*merge fix\/checkout-env.*--prod.*promote/i);
      assert.match(logs[2]!, /\[dry-run\].*roll back.*dpl_prev/);

      // Rules are still enforced even in dry-run mode.
      await assert.rejects(() => vercel.preview(repo.project, "main"), /Refused to preview/);
      await assert.rejects(() => vercel.ship(repo.project, "fix/other"), /Refused to ship/);
      await assert.rejects(() => vercel.rollBack(repo.project, "dpl_wrong"), /rules only allow rolling back to dpl_prev/);
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });
});

describe("createVercel.preview", () => {
  test("refuses a branch with settings the CLI would run here, and runs no hooks", async () => {
    const repo = createTestRepo();
    try {
      const planted = join(repo.dir, "hook-ran");
      mkdirSync(join(repo.dir, ".git", "hooks"), { recursive: true });
      writeFileSync(join(repo.dir, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch "${planted}"\n`, { mode: 0o755 });
      git(repo.dir, "-c", "core.hooksPath=/dev/null", "checkout", "-q", "fix/checkout-env");
      writeFileSync(join(repo.dir, "vercel.ts"), "export default {};\n");
      git(repo.dir, "add", "vercel.ts");
      git(repo.dir, "commit", "-q", "-m", "settings as a program");
      git(repo.dir, "-c", "core.hooksPath=/dev/null", "checkout", "-q", "wip/other-work");
      rmSync(planted, { force: true });
      const { run, calls } = mockRunner(() => ({ exitCode: 0, stdout: "", stderr: "" }));
      const vercel = createVercel({ store: new Store(makeTempDir("incident-store-")), run, dryRun: false, log: () => {} });
      await assert.rejects(() => vercel.preview(repo.project, "fix/checkout-env"), /vercel\.ts would run on this Mac/);
      assert.equal(calls.length, 0);
      assert.equal(existsSync(planted), false);
    } finally {
      repo.cleanup();
    }
  });

  test("deploys the fix branch from a clean worktree (respecting project.root) and cleans up", async () => {
    const repo = createTestRepo({ root: "practice-app" });
    const { store, cleanup: cleanupStore } = makeStore();
    try {
      let seenFileContent = "";
      let seenWorktreeDir = "";
      const { run, calls } = mockRunner((call) => {
        seenWorktreeDir = call.cwd ?? "";
        seenFileContent = readFileSync(join(seenWorktreeDir, "app.txt"), "utf8");
        return {
          // Vercel CLI 59.5.0 non-interactive envelope shape.
          stdout: JSON.stringify({
            status: "ok",
            deployment: {
              id: "dpl_preview_123",
              url: "https://practice-shop-preview-123.example.com",
              readyState: "READY",
              target: null,
            },
            message: "Deployment ready.",
          }),
          stderr: "",
          exitCode: 0,
        };
      });

      const vercel = createVercel({
        store,
        reader: makeReader(() => []),
        dryRun: false,
        run,
        scope: "my-team",
      });

      const preview = await vercel.preview(repo.project, "fix/checkout-env");

      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.command, "vercel");
      assert.deepEqual(calls[0]!.args, [
        "deploy",
        "--project",
        "practice-shop-vc",
        "--yes",
        "--non-interactive",
        "--json",
        "--scope",
        "my-team",
      ]);
      // Deployed the fix branch code, not main's broken code.
      assert.equal(seenFileContent.trim(), "version=fixed");
      assert.equal(readFileSync(join(repo.dir, "practice-app", "app.txt"), "utf8").trim(), "version=broken");
      // Temporary worktree was removed after deploy.
      assert.ok(seenWorktreeDir.length > 0);
      assert.equal(existsSync(seenWorktreeDir), false);

      assert.equal(preview.id, "dpl_preview_123");
      assert.equal(preview.url, "https://practice-shop-preview-123.example.com");
      assert.equal(preview.state, "ready");
      assert.equal(preview.target, "preview");
      assert.equal(preview.live, false);
      assert.equal(preview.commit, git(repo.dir, "rev-parse", "refs/heads/fix/checkout-env"));
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("parses flat JSON output and returns state=failed on build error JSON", async () => {
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore();
    try {
      const flatRunner = mockRunner(() => ({
        stdout: JSON.stringify({
          id: "dpl_flat_1",
          url: "flat-preview.example.com",
          readyState: "READY",
        }),
        stderr: "",
        exitCode: 0,
      }));
      const okVercel = createVercel({ store, reader: makeReader(() => []), dryRun: false, run: flatRunner.run });
      const ok = await okVercel.preview(repo.project, "fix/checkout-env");
      assert.equal(ok.url, "https://flat-preview.example.com");
      assert.equal(ok.state, "ready");

      const buildFailRunner = mockRunner(() => ({
        stdout: JSON.stringify({
          id: "dpl_failed_preview",
          url: "https://failed-preview.example.com",
          readyState: "ERROR",
          target: null,
          error: { name: "BUILD_ERROR", message: "TypeScript error" },
        }),
        stderr: "",
        exitCode: 1,
      }));
      const failVercel = createVercel({ store, reader: makeReader(() => []), dryRun: false, run: buildFailRunner.run });
      const failed = await failVercel.preview(repo.project, "fix/checkout-env");
      assert.equal(failed.id, "dpl_failed_preview");
      assert.equal(failed.state, "failed");
      assert.equal(failed.target, "preview");
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("refuses unsafe branches, invalid project names, auth failures, and accidental production deploys", async () => {
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore();
    try {
      const vercel = createVercel({
        store,
        reader: makeReader(() => []),
        dryRun: false,
        run: async () => ({ stdout: "", stderr: "Error: Not authorized", exitCode: 1 }),
      });

      for (const bad of ["main", "master", "production", "HEAD", "--prod", "a..b", ""]) {
        await assert.rejects(() => vercel.preview(repo.project, bad), /Refused to preview/);
      }
      await assert.rejects(
        () => vercel.preview({ ...repo.project, vercelProject: "--all" }, "fix/checkout-env"),
        /Invalid vercelProject/,
      );
      await assert.rejects(() => vercel.preview(repo.project, "fix/checkout-env"), /Not authorized/);

      const accidentalProd = createVercel({
        store,
        reader: makeReader(() => []),
        dryRun: false,
        run: async () => ({
          stdout: JSON.stringify({ id: "dpl_oops", url: "https://oops.example.com", readyState: "READY", target: "production" }),
          stderr: "",
          exitCode: 0,
        }),
      });
      await assert.rejects(
        () => accidentalProd.preview(repo.project, "fix/checkout-env"),
        /Expected a preview deployment/,
      );
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });
});

describe("createVercel.ship", () => {
  test("refuses unless src/rules.ts mayShip allows it", async () => {
    const repo = createTestRepo();
    const cases: { name: string; incidents: StoredIncident[]; branch: string; pattern: RegExp }[] = [
      { name: "no incident", incidents: [], branch: "fix/checkout-env", pattern: /nobody has approved/ },
      {
        name: "not approved yet",
        incidents: [approvedIncident("fix/checkout-env", { state: "waiting_for_approval" })],
        branch: "fix/checkout-env",
        pattern: /nobody has approved/,
      },
      {
        name: "different branch",
        incidents: [approvedIncident("fix/other")],
        branch: "fix/checkout-env",
        pattern: /isn't the branch that was approved/,
      },
      {
        name: "unchecked fix",
        incidents: [approvedIncident("fix/checkout-env", { progress: { outbox: [] } })],
        branch: "fix/checkout-env",
        pattern: /hasn't been checked/,
      },
      {
        name: "missing previewUrl",
        incidents: [approvedIncident("fix/checkout-env", { previewUrl: undefined })],
        branch: "fix/checkout-env",
        pattern: /hasn't been checked/,
      },
      {
        name: "unsafe branch",
        incidents: [approvedIncident("main")],
        branch: "main",
        pattern: /safe fix branch/,
      },
    ];

    try {
      for (const tc of cases) {
        const { store, cleanup } = makeStore(tc.incidents);
        try {
          const { run, calls } = mockRunner(() => {
            throw new Error("vercel must not be called when refused");
          });
          const vercel = createVercel({ store, reader: makeReader(() => []), dryRun: false, run });
          await assert.rejects(() => vercel.ship(repo.project, tc.branch), tc.pattern, tc.name);
          assert.equal(calls.length, 0, tc.name);
        } finally {
          cleanup();
        }
      }
    } finally {
      repo.cleanup();
    }
  });

  test("merges into main, deploys to prod, and skips promote when it goes live by itself", async () => {
    const clock = new Clock();
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const deployments: Deployment[] = [makeDeployment("dpl_old", clock.ago(30), { live: true })];
      const { run, calls } = mockRunner((call) => {
        assert.equal(call.args[0], "deploy");
        // Verify the deploy directory contains the merged code.
        assert.equal(readFileSync(join(call.cwd!, "app.txt"), "utf8").trim(), "version=fixed");
        // Simulate auto-assignment putting the new deployment live immediately.
        for (const d of deployments) d.live = false;
        deployments.unshift(makeDeployment("dpl_ship_1", clock.now().toISOString(), { live: true }));
        return {
          stdout: JSON.stringify({
            status: "ok",
            deployment: {
              id: "dpl_ship_1",
              url: "https://shop-ship-1.example.com",
              readyState: "READY",
              target: "production",
            },
          }),
          stderr: "",
          exitCode: 0,
        };
      });

      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });

      const shipped = await vercel.ship(repo.project, "fix/checkout-env");
      assert.equal(shipped.id, "dpl_ship_1");
      assert.equal(shipped.target, "production");
      assert.equal(shipped.state, "ready");
      assert.equal(shipped.live, true);

      // Fix was merged into local main so the next push doesn't undo it.
      assert.equal(git(repo.dir, "show", "main:app.txt"), "version=fixed");
      // Only deploy ran; promote wasn't needed because it went live by itself.
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]!.args, [
        "deploy",
        "--prod",
        "--project",
        "practice-shop-vc",
        "--yes",
        "--non-interactive",
        "--json",
      ]);
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("promotes the production deployment when auto-assignment is paused after a rollback", async () => {
    const clock = new Clock();
    // Also test merging when a different branch is checked out in project.path.
    const repo = createTestRepo({ checkoutBranch: "wip/other-work" });
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const deployments: Deployment[] = [
        makeDeployment("dpl_broken", clock.ago(10), { live: false }),
        makeDeployment("dpl_rolled_back", clock.ago(40), { live: true }),
      ];

      const { run, calls } = mockRunner((call) => {
        if (call.args[0] === "deploy") {
          // Ready in production, but NOT live yet because a rollback paused auto-assignment.
          deployments.unshift(makeDeployment("dpl_fix_prod", clock.now().toISOString(), { live: false }));
          return {
            stdout: JSON.stringify({
              status: "ok",
              deployment: {
                id: "dpl_fix_prod",
                url: "https://shop-fix-prod.example.com",
                readyState: "READY",
                target: "production",
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (call.args[0] === "promote") {
          for (const d of deployments) d.live = d.id === call.args[1];
          return { stdout: "Promoted", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${call.args.join(" ")}`);
      });

      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });

      const shipped = await vercel.ship(repo.project, "fix/checkout-env");
      assert.equal(shipped.id, "dpl_fix_prod");
      assert.equal(shipped.live, true);

      // Both deploy and promote ran.
      assert.equal(calls.length, 2);
      assert.equal(calls[0]!.args[0], "deploy");
      assert.deepEqual(calls[1]!.args, ["promote", "dpl_fix_prod", "--yes", "--non-interactive"]);

      // User's checked-out branch was untouched, while main has the merged fix.
      assert.equal(git(repo.dir, "symbolic-ref", "--short", "HEAD"), "wip/other-work");
      assert.equal(git(repo.dir, "show", "main:app.txt"), "version=fixed");
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("returns live=false if promote succeeds while traffic switch is still in flight", async () => {
    const clock = new Clock();
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const deployments: Deployment[] = [makeDeployment("dpl_prev", clock.ago(40), { live: true })];
      const { run } = mockRunner((call) => {
        if (call.args[0] === "deploy") {
          deployments.unshift(makeDeployment("dpl_queued", clock.now().toISOString(), { live: false }));
          return {
            stdout: JSON.stringify({
              id: "dpl_queued",
              url: "https://shop-queued.example.com",
              readyState: "READY",
              target: "production",
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        // Promote queued (e.g. rolling release); domain hasn't switched yet.
        return { stdout: "Promotion has been queued", stderr: "", exitCode: 0 };
      });

      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });

      const shipped = await vercel.ship(repo.project, "fix/checkout-env");
      assert.equal(shipped.id, "dpl_queued");
      assert.equal(shipped.state, "ready");
      assert.equal(shipped.live, false);
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("waits for a building deployment to become ready and promotes it when auto-assign is paused", async () => {
    const clock = new Clock();
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const deployments: Deployment[] = [makeDeployment("dpl_prev", clock.ago(40), { live: true })];
      let pollCount = 0;
      const sleeps: number[] = [];

      const reader: VercelReader = {
        deployments: async () => {
          pollCount += 1;
          const built = deployments.find((d) => d.id === "dpl_async_build");
          // Still building on poll 1; becomes ready (but not live, because of rollback) on poll 2.
          if (built && pollCount >= 2) built.state = "ready";
          return structuredClone(deployments);
        },
        buildLogs: async () => [],
        errorLogs: async () => [],
      };

      const { run, calls } = mockRunner((call) => {
        if (call.args[0] === "deploy") {
          deployments.unshift(
            makeDeployment("dpl_async_build", clock.now().toISOString(), { state: "building", live: false }),
          );
          return {
            stdout: JSON.stringify({
              id: "dpl_async_build",
              url: "https://shop-async.example.com",
              readyState: "BUILDING",
              target: "production",
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (call.args[0] === "promote") {
          for (const d of deployments) d.live = d.id === call.args[1];
          return { stdout: "Promoted", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${call.args.join(" ")}`);
      });

      const vercel = createVercel({
        store,
        reader,
        dryRun: false,
        run,
        pollIntervalMs: 100,
        deployTimeoutMs: 1_000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        now: clock.now,
      });

      const shipped = await vercel.ship(repo.project, "fix/checkout-env");
      assert.equal(shipped.id, "dpl_async_build");
      assert.equal(shipped.state, "ready");
      assert.equal(shipped.live, true);
      assert.deepEqual(sleeps, [100]);
      assert.deepEqual(
        calls.map((c) => c.args[0]),
        ["deploy", "promote"],
      );
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("reports a failed async production build, and fails cleanly if it never finishes", async () => {
    const clock = new Clock();
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      // Case 1: transitions from building -> failed.
      const failingList: Deployment[] = [
        makeDeployment("dpl_async_fail", clock.now().toISOString(), { state: "failed", live: false }),
      ];
      const failVercel = createVercel({
        store,
        reader: makeReader(() => failingList),
        dryRun: false,
        run: async () => ({
          stdout: JSON.stringify({
            id: "dpl_async_fail",
            url: "https://shop-async-fail.example.com",
            readyState: "BUILDING",
            target: "production",
          }),
          stderr: "",
          exitCode: 0,
        }),
        pollIntervalMs: 100,
        deployTimeoutMs: 500,
        sleep: async () => {},
        now: clock.now,
      });
      const failed = await failVercel.ship(repo.project, "fix/checkout-env");
      assert.equal(failed.state, "failed");
      assert.equal(failed.live, false);

      // Case 2: stays building past deployTimeoutMs.
      const stuckList: Deployment[] = [
        makeDeployment("dpl_async_stuck", clock.now().toISOString(), { state: "building", live: false }),
      ];
      const stuckVercel = createVercel({
        store,
        reader: makeReader(() => stuckList),
        dryRun: false,
        run: async () => ({
          stdout: JSON.stringify({
            id: "dpl_async_stuck",
            url: "https://shop-async-stuck.example.com",
            readyState: "BUILDING",
            target: "production",
          }),
          stderr: "",
          exitCode: 0,
        }),
        pollIntervalMs: 100,
        deployTimeoutMs: 250,
        sleep: async () => {},
        now: clock.now,
      });
      await assert.rejects(
        () => stuckVercel.ship(repo.project, "fix/checkout-env"),
        /still building after 250ms so it could not be promoted/,
      );
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("pushes merged main to origin when a remote exists, and fails before deploy if push is rejected", async () => {
    const clock = new Clock();
    const repo = createTestRepo();
    const remoteDir = makeTempDir("incident-vercel-origin-");
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      // Set up a local bare remote as origin (no network).
      git(remoteDir, "init", "--bare");
      git(repo.dir, "remote", "add", "origin", remoteDir);
      git(repo.dir, "push", "-u", "origin", "main");

      // Dry-run must NOT push to origin.
      const dryVercel = createVercel({
        store,
        reader: makeReader(() => []),
        log: () => {},
        now: clock.now,
      });
      const remoteBefore = git(remoteDir, "rev-parse", "refs/heads/main");
      await dryVercel.ship(repo.project, "fix/checkout-env");
      assert.equal(git(remoteDir, "rev-parse", "refs/heads/main"), remoteBefore);

      // Real ship merges AND pushes to origin before deploying.
      const deployments: Deployment[] = [];
      const { run } = mockRunner(() => {
        deployments.unshift(makeDeployment("dpl_pushed_1", clock.now().toISOString(), { live: true }));
        return {
          stdout: JSON.stringify({
            id: "dpl_pushed_1",
            url: "https://shop-pushed-1.example.com",
            readyState: "READY",
            target: "production",
          }),
          stderr: "",
          exitCode: 0,
        };
      });
      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });

      const localBefore = git(repo.dir, "rev-parse", "main");
      const shipped = await vercel.ship(repo.project, "fix/checkout-env");
      assert.equal(shipped.live, true);
      assert.equal(git(remoteDir, "show", "main:app.txt"), "version=fixed");
      // The person's own branch and files are left alone.
      assert.equal(git(repo.dir, "rev-parse", "main"), localBefore);
      assert.equal(git(repo.dir, "show", "main:app.txt"), "version=broken");

      // The remote refuses the next push.
      const hook = join(remoteDir, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      git(remoteDir, "config", "core.hooksPath", join(remoteDir, "hooks"));
      git(repo.dir, "checkout", "-b", "fix/second");
      writeFileSync(join(repo.dir, "second.txt"), "second fix\n");
      git(repo.dir, "add", ".");
      git(repo.dir, "commit", "-m", "Second fix");
      git(repo.dir, "update-ref", "refs/incident-agent/previewed/fix/second", "HEAD");
      git(repo.dir, "checkout", "main");
      store.save(approvedIncident("fix/second", { id: "practice-shop-second" }));

      const { run: noDeployRun, calls: noDeployCalls } = mockRunner(() => {
        throw new Error("vercel deploy must not run if git push failed");
      });
      const failingPushVercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run: noDeployRun,
        now: clock.now,
      });

      await assert.rejects(
        () => failingPushVercel.ship(repo.project, "fix/second"),
        /Could not push "main" to "origin"/,
      );
      assert.equal(noDeployCalls.length, 0);
      assert.equal(git(repo.dir, "worktree", "list").split("\n").length, 1);
    } finally {
      cleanupStore();
      repo.cleanup();
      rmSync(remoteDir, { recursive: true, force: true });
    }
  });

  test("sends the approved fix and nothing else when local main has unpushed work and is behind", async () => {
    const repo = createTestRepo({ checkoutBranch: "main" });
    const remoteDir = makeTempDir("incident-vercel-origin-");
    const otherDir = makeTempDir("incident-vercel-other-");
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    const commitFile = (dir: string, name: string) => {
      writeFileSync(join(dir, name), `${name}\n`);
      git(dir, "add", name);
      git(dir, "commit", "-m", `Add ${name}`);
    };
    try {
      git(remoteDir, "init", "--bare", "-b", "main");
      git(repo.dir, "remote", "add", "origin", remoteDir);
      git(repo.dir, "push", "-u", "origin", "main");
      // Someone else pushes, so local main is behind without knowing it.
      git(otherDir, "clone", remoteDir, ".");
      git(otherDir, "config", "user.name", "Other User");
      git(otherDir, "config", "user.email", "other@example.com");
      commitFile(otherDir, "theirs.txt");
      git(otherDir, "push", "origin", "main");
      // The person has an unpushed commit, and a half-finished edit.
      commitFile(repo.dir, "unpushed.txt");
      writeFileSync(join(repo.dir, "app.txt"), "half-finished\n");
      const before = [git(repo.dir, "rev-parse", "main"), git(repo.dir, "status", "--porcelain")];

      let deployedFiles: boolean[] = [];
      const { run } = mockRunner((call) => {
        if (call.args[0] === "deploy") deployedFiles = ["theirs.txt", "unpushed.txt"].map((name) => existsSync(join(call.cwd!, name)));
        return {
          stdout: JSON.stringify({ id: "dpl_1", url: "one.example.com", readyState: "READY", target: "production" }),
          stderr: "",
          exitCode: 0,
        };
      });
      const vercel = createVercel({ store, reader: makeReader(() => []), dryRun: false, run });
      await vercel.ship(repo.project, "fix/checkout-env");

      assert.deepEqual(deployedFiles, [true, false]);
      assert.equal(git(remoteDir, "show", "main:app.txt"), "version=fixed");
      assert.equal(git(remoteDir, "show", "main:theirs.txt"), "theirs.txt");
      assert.doesNotMatch(git(remoteDir, "log", "--format=%s", "main"), /unpushed/);
      assert.deepEqual([git(repo.dir, "rev-parse", "main"), git(repo.dir, "status", "--porcelain")], before);
      assert.equal(readFileSync(join(repo.dir, "app.txt"), "utf8"), "half-finished\n");
    } finally {
      cleanupStore();
      repo.cleanup();
      rmSync(remoteDir, { recursive: true, force: true });
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  test("handles failure halfway through shipping: merge succeeds but deploy fails", async () => {
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const vercel = createVercel({
        store,
        reader: makeReader(() => []),
        dryRun: false,
        run: async () => ({ stdout: "", stderr: "Error: Vercel service unavailable", exitCode: 1 }),
      });

      await assert.rejects(
        () => vercel.ship(repo.project, "fix/checkout-env"),
        /Merged fix\/checkout-env into main.*deploying to production failed.*Vercel service unavailable/,
      );
      // The merge did happen, which is why the error explicitly warns about main.
      assert.equal(git(repo.dir, "show", "main:app.txt"), "version=fixed");
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("handles failure halfway through shipping: merge and deploy succeed, but promote fails", async () => {
    const clock = new Clock();
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const deployments: Deployment[] = [makeDeployment("dpl_prev", clock.ago(40), { live: true })];
      const { run } = mockRunner((call) => {
        if (call.args[0] === "deploy") {
          deployments.unshift(makeDeployment("dpl_staged", clock.now().toISOString(), { live: false }));
          return {
            stdout: JSON.stringify({
              status: "ok",
              deployment: {
                id: "dpl_staged",
                url: "https://shop-staged.example.com",
                readyState: "READY",
                target: "production",
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (call.args[0] === "promote") {
          return { stdout: "", stderr: "Error: Promotion timed out", exitCode: 1 };
        }
        throw new Error(`Unexpected command: ${call.args.join(" ")}`);
      });

      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });

      await assert.rejects(
        () => vercel.ship(repo.project, "fix/checkout-env"),
        /Merged fix\/checkout-env into main.*deployed dpl_staged.*promoting it failed.*Promotion timed out/,
      );
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("handles failure halfway through shipping: checking live status after deploy fails", async () => {
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const reader: VercelReader = {
        deployments: async () => {
          throw new Error("Vercel API rate limited");
        },
        buildLogs: async () => [],
        errorLogs: async () => [],
      };
      const vercel = createVercel({
        store,
        reader,
        dryRun: false,
        run: async () => ({
          stdout: JSON.stringify({
            id: "dpl_prod_9",
            url: "https://shop-9.example.com",
            readyState: "READY",
            target: "production",
          }),
          stderr: "",
          exitCode: 0,
        }),
      });

      await assert.rejects(
        () => vercel.ship(repo.project, "fix/checkout-env"),
        /Merged fix\/checkout-env into main.*deployed dpl_prod_9.*checking whether it went live failed.*rate limited/,
      );
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("ships the commit that was previewed, not commits added to the branch afterwards", async () => {
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const { run } = mockRunner((call) => {
        if (call.args[0] !== "deploy") return { stdout: "", stderr: "", exitCode: 0 };
        const prod = call.args.includes("--prod");
        if (prod) assert.equal(existsSync(join(call.cwd!, "unreviewed.txt")), false);
        const id = prod ? "dpl_prod" : "dpl_preview";
        return {
          stdout: JSON.stringify({ id, url: `${id}.example.com`, readyState: "READY", target: prod ? "production" : null }),
          stderr: "",
          exitCode: 0,
        };
      });
      const vercel = createVercel({ store, reader: makeReader(() => []), dryRun: false, run });
      await vercel.preview(repo.project, "fix/checkout-env");

      git(repo.dir, "checkout", "fix/checkout-env");
      writeFileSync(join(repo.dir, "unreviewed.txt"), "added after approval\n");
      git(repo.dir, "add", "unreviewed.txt");
      git(repo.dir, "commit", "-m", "Added after the preview");
      git(repo.dir, "checkout", "wip/other-work");

      await vercel.ship(repo.project, "fix/checkout-env");
      assert.equal(git(repo.dir, "show", "main:app.txt"), "version=fixed");
      assert.doesNotMatch(git(repo.dir, "log", "--format=%s", "main"), /after the preview/);

      // Without a preview there's nothing anyone approved.
      git(repo.dir, "update-ref", "-d", "refs/incident-agent/previewed/fix/checkout-env");
      await assert.rejects(() => vercel.ship(repo.project, "fix/checkout-env"), /never previewed/);
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });

  test("uses origin's main branch whatever the local one tracks", async () => {
    const repo = createTestRepo();
    const remoteDir = makeTempDir("incident-vercel-origin-");
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      git(remoteDir, "init", "--bare", "-b", "main");
      git(repo.dir, "remote", "add", "origin", remoteDir);
      git(repo.dir, "push", "origin", "main");
      // origin/staging is ahead with something that mustn't reach production.
      git(repo.dir, "checkout", "-b", "staging", "main");
      writeFileSync(join(repo.dir, "staging.txt"), "not for production\n");
      git(repo.dir, "add", "staging.txt");
      git(repo.dir, "commit", "-m", "Staging only");
      git(repo.dir, "push", "origin", "staging");
      git(repo.dir, "checkout", "wip/other-work");
      git(repo.dir, "branch", "--set-upstream-to=origin/staging", "main");
      const stagingBefore = git(remoteDir, "rev-parse", "staging");

      assert.equal(fetchMain(repo.dir).ref, "refs/remotes/origin/main");
      const { run } = mockRunner((call) => {
        if (call.args[0] === "deploy") assert.equal(existsSync(join(call.cwd!, "staging.txt")), false);
        return {
          stdout: JSON.stringify({ id: "dpl_1", url: "one.example.com", readyState: "READY", target: "production" }),
          stderr: "",
          exitCode: 0,
        };
      });
      const vercel = createVercel({ store, reader: makeReader(() => []), dryRun: false, run });
      await vercel.ship(repo.project, "fix/checkout-env");

      assert.equal(git(remoteDir, "show", "main:app.txt"), "version=fixed");
      assert.equal(git(remoteDir, "rev-parse", "staging"), stagingBefore);
    } finally {
      cleanupStore();
      repo.cleanup();
      rmSync(remoteDir, { recursive: true, force: true });
    }
  });

  test("with no remote, never touches a checked-out main, and leaves nothing behind on a conflict", async () => {
    const onMain = createTestRepo({ checkoutBranch: "main" });
    const conflictRepo = createTestRepo({ conflictOnMain: true });
    const { store, cleanup: cleanupStore } = makeStore([approvedIncident("fix/checkout-env")]);
    try {
      const { run, calls } = mockRunner(() => {
        throw new Error("vercel must not be called when git merge fails");
      });
      const vercel = createVercel({ store, reader: makeReader(() => []), dryRun: false, run });

      const before = git(onMain.dir, "rev-parse", "main");
      await assert.rejects(() => vercel.ship(onMain.project, "fix/checkout-env"), /it's checked out/);
      assert.equal(git(onMain.dir, "rev-parse", "main"), before);
      assert.equal(readFileSync(join(onMain.dir, "app.txt"), "utf8").trim(), "version=broken");

      const conflictBefore = git(conflictRepo.dir, "rev-parse", "main");
      await assert.rejects(() => vercel.ship(conflictRepo.project, "fix/checkout-env"), /Could not merge/);
      assert.equal(git(conflictRepo.dir, "rev-parse", "main"), conflictBefore);
      assert.equal(git(conflictRepo.dir, "status", "--porcelain"), "");
      assert.equal(git(conflictRepo.dir, "worktree", "list").split("\n").length, 1);
      assert.equal(calls.length, 0);
    } finally {
      cleanupStore();
      onMain.cleanup();
      conflictRepo.cleanup();
    }
  });

  test("detects master, origin/HEAD, and rejects escaping project.root paths", () => {
    const repo = createTestRepo({ mainBranch: "master" });
    const trunkRepo = createTestRepo({ mainBranch: "trunk" });
    try {
      assert.equal(detectMainBranch(repo.dir), "master");
      assert.throws(() => detectMainBranch(trunkRepo.dir), /Could not find the main branch/);
      // Point origin/HEAD at origin/trunk and verify detection picks trunk.
      git(trunkRepo.dir, "update-ref", "refs/remotes/origin/trunk", git(trunkRepo.dir, "rev-parse", "trunk"));
      git(trunkRepo.dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
      assert.equal(detectMainBranch(trunkRepo.dir), "trunk");
      assert.equal(detectMainBranch(trunkRepo.dir, "trunk"), "trunk");

      assert.throws(() => resolveDeployDir(repo.dir, "../outside"), /escapes the repository/);
      assert.throws(() => resolveDeployDir(repo.dir, "does-not-exist"), /does not exist/);
    } finally {
      repo.cleanup();
      trunkRepo.cleanup();
    }
  });

  test("rejects unsafe scope or mainBranch options upfront", () => {
    const { store, cleanup } = makeStore();
    try {
      assert.throws(() => createVercel({ store, scope: "--all" }), /Invalid scope/);
      assert.throws(() => createVercel({ store, mainBranch: "--force" }), /Invalid mainBranch/);
      assert.throws(() => createVercel({ store, mainBranch: "a..b" }), /Invalid mainBranch/);
    } finally {
      cleanup();
    }
  });
});

describe("createVercel.rollBack", () => {
  test("rolls back to the exact deployment src/rules.ts allowed and verifies it is live", async () => {
    const clock = new Clock();
    const deployments: Deployment[] = [
      makeDeployment("dpl_bad", clock.ago(5), { live: true }),
      makeDeployment("dpl_good", clock.ago(30)),
    ];
    const { store, cleanup } = makeStore([investigatingIncident("dpl_bad", clock.ago(1))]);
    try {
      const { run, calls } = mockRunner((call) => {
        assert.equal(call.command, "vercel");
        assert.deepEqual(call.args, ["rollback", "dpl_good", "--yes", "--non-interactive"]);
        for (const d of deployments) d.live = d.id === "dpl_good";
        return { stdout: "Rolled back", stderr: "", exitCode: 0 };
      });

      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });

      const project: Project = {
        name: "practice-shop",
        path: "/tmp/nonexistent-rollback-dir",
        vercelProject: "practice-shop-vc",
        url: "https://shop.example.com",
        pages: ["/"],
        checks: ["npm run check"],
      };

      const restored = await vercel.rollBack(project, "dpl_good");
      assert.equal(calls.length, 1);
      assert.equal(restored.id, "dpl_good");
      assert.equal(restored.live, true);
    } finally {
      cleanup();
    }
  });

  test("refuses if src/rules.ts says no or if caller asks for a different deployment than allowed", async () => {
    const clock = new Clock();
    const deployments: Deployment[] = [
      makeDeployment("dpl_bad", clock.ago(5), { live: true }),
      makeDeployment("dpl_prev", clock.ago(30)),
      makeDeployment("dpl_older", clock.ago(60)),
    ];
    const project: Project = {
      name: "practice-shop",
      path: "/tmp/nonexistent",
      vercelProject: "practice-shop-vc",
      url: "https://shop.example.com",
      pages: ["/"],
      checks: ["npm run check"],
    };

    const { store: emptyStore, cleanup: c1 } = makeStore();
    const { store: activeStore, cleanup: c2 } = makeStore([investigatingIncident("dpl_bad", clock.ago(1))]);
    try {
      const { run, calls } = mockRunner(() => {
        throw new Error("vercel rollback must not run when refused");
      });

      const noIncidentVercel = createVercel({
        store: emptyStore,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });
      await assert.rejects(() => noIncidentVercel.rollBack(project, "dpl_prev"), /Refused to roll back/);

      const wrongTargetVercel = createVercel({
        store: activeStore,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });
      // Caller asks for dpl_older when rules only allow dpl_prev.
      await assert.rejects(
        () => wrongTargetVercel.rollBack(project, "dpl_older"),
        /rules only allow rolling back to dpl_prev/,
      );
      await assert.rejects(() => wrongTargetVercel.rollBack(project, "status"), /Invalid deploymentId/);
      await assert.rejects(() => wrongTargetVercel.rollBack(project, "--yes"), /Invalid deploymentId/);
      assert.equal(calls.length, 0);
    } finally {
      c1();
      c2();
    }
  });

  test("promotes the version when the free plan refuses the rollback, and fails on any other refusal", async () => {
    const clock = new Clock();
    const deployments: Deployment[] = [
      makeDeployment("dpl_bad", clock.ago(5), { live: true }),
      makeDeployment("dpl_prev", clock.ago(30)),
    ];
    const project: Project = {
      name: "practice-shop",
      path: "/tmp/nonexistent",
      vercelProject: "practice-shop-vc",
      url: "https://shop.example.com",
      pages: ["/"],
      checks: ["npm run check"],
    };
    const { store, cleanup } = makeStore([investigatingIncident("dpl_bad", clock.ago(1))]);
    try {
      // What the free plan really answers when our own fix failed.
      const refusal = "Error: To rollback further than the previous production deployment, upgrade to pro. (402)";
      const refusing = (stderr: string, promoteExit: number) => {
        let live = "dpl_bad";
        const commands: string[] = [];
        const vercel = createVercel({
          store,
          reader: makeReader(() => deployments.map((d) => ({ ...d, live: d.id === live }))),
          dryRun: false,
          run: async (_command, args) => {
            commands.push(args.slice(0, 2).join(" "));
            if (args[0] === "rollback") return { stdout: "", stderr, exitCode: 1 };
            if (promoteExit === 0) live = args[1]!;
            return { stdout: "", stderr: "promote refused", exitCode: promoteExit };
          },
          now: clock.now,
        });
        return { vercel, commands };
      };
      const free = refusing(refusal, 0);
      assert.equal((await free.vercel.rollBack(project, "dpl_prev")).id, "dpl_prev");
      assert.deepEqual(free.commands, ["rollback dpl_prev", "promote dpl_prev"]);
      await assert.rejects(() => refusing(refusal, 1).vercel.rollBack(project, "dpl_prev"), /promote refused/);

      const other = refusing("Error: Another rollback is in progress. (409)", 0);
      await assert.rejects(() => other.vercel.rollBack(project, "dpl_prev"), /in progress/);
      assert.deepEqual(other.commands, ["rollback dpl_prev"]);

      // CLI exited 0, but the live deployment did NOT actually become dpl_prev.
      const wrongLive = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
        now: clock.now,
      });
      await assert.rejects(
        () => wrongLive.rollBack(project, "dpl_prev"),
        /did not make it live \(live deployment is dpl_bad\)/,
      );
    } finally {
      cleanup();
    }
  });

  test("rolls back a failed fix to liveBefore, skipping over the earlier broken release", async () => {
    const clock = new Clock();
    const deployments: Deployment[] = [
      makeDeployment("dpl_fix_live", clock.ago(2), { live: true }),
      makeDeployment("dpl_bad_release", clock.ago(20)),
      makeDeployment("dpl_good_before", clock.ago(90)),
    ];
    const watchingIncident: StoredIncident = approvedIncident("fix/checkout-env", {
      state: "watching",
      progress: {
        rollback: "done",
        rolledBackFrom: "dpl_bad_release",
        investigated: true,
        checked: true,
        liveBefore: "dpl_good_before",
        shipped: "dpl_fix_live",
        shipSentAt: clock.ago(3),
        shippedAt: clock.ago(2),
        stillBroken: true,
        undo: "started",
        outbox: [],
      },
    });
    const { store, cleanup } = makeStore([watchingIncident]);
    try {
      const { run, calls } = mockRunner((call) => {
        for (const d of deployments) d.live = d.id === call.args[1];
        return { stdout: "Rolled back", stderr: "", exitCode: 0 };
      });
      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });
      const project: Project = {
        name: "practice-shop",
        path: "/tmp/nonexistent",
        vercelProject: "practice-shop-vc",
        url: "https://shop.example.com",
        pages: ["/"],
        checks: ["npm run check"],
      };

      // Refuses going back to the bad release in between.
      await assert.rejects(
        () => vercel.rollBack(project, "dpl_bad_release"),
        /rules only allow rolling back to dpl_good_before/,
      );
      assert.equal(calls.length, 0);

      // Allows going back to liveBefore.
      const restored = await vercel.rollBack(project, "dpl_good_before");
      assert.equal(restored.id, "dpl_good_before");
      assert.equal(restored.live, true);
      assert.deepEqual(calls[0]!.args, ["rollback", "dpl_good_before", "--yes", "--non-interactive"]);
    } finally {
      cleanup();
    }
  });
});

describe("stand-in vercel executable via runCommand", () => {
  test("spawns a real stand-in vercel script without shell interpolation", async () => {
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore();
    const binDir = makeTempDir("incident-fake-vercel-");
    const script = join(binDir, "fake-vercel.mjs");
    writeFileSync(
      script,
      [
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const args = process.argv.slice(2);",
        "const content = readFileSync(join(process.cwd(), 'app.txt'), 'utf8').trim();",
        "if (args[0] === 'deploy' && content === 'version=fixed') {",
        "  process.stdout.write(JSON.stringify({ status: 'ok', deployment: { id: 'dpl_bin_1', url: 'https://bin-preview.example.com', readyState: 'READY', target: null } }));",
        "  process.exit(0);",
        "}",
        "process.stderr.write('unexpected args: ' + args.join(' '));",
        "process.exit(1);",
      ].join("\n"),
    );

    try {
      const standInRun: RunCommand = (command, args, options) => {
        assert.equal(command, "vercel");
        return runCommand(process.execPath, [script, ...args], options);
      };
      const vercel = createVercel({
        store,
        reader: makeReader(() => []),
        dryRun: false,
        run: standInRun,
      });

      const preview = await vercel.preview(repo.project, "fix/checkout-env");
      assert.equal(preview.id, "dpl_bin_1");
      assert.equal(preview.url, "https://bin-preview.example.com");
      assert.equal(preview.state, "ready");
      assert.equal(preview.target, "preview");
    } finally {
      cleanupStore();
      repo.cleanup();
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe("end-to-end with src/loop.ts", () => {
  test("rolls back, previews, merges, deploys, promotes after rollback, and watches until resolved", async () => {
    const clock = new Clock();
    const repo = createTestRepo();
    const { store, cleanup: cleanupStore } = makeStore();
    try {
      const deployments: Deployment[] = [
        makeDeployment("dpl_bad", clock.ago(5), { live: true }),
        makeDeployment("dpl_prev", clock.ago(60)),
      ];
      let autoAssign = true;
      const cliHistory: string[] = [];

      const { run } = mockRunner((call) => {
        cliHistory.push(`${call.args[0]} ${call.args.slice(1).join(" ")}`);
        if (call.args[0] === "rollback") {
          const target = call.args[1]!;
          for (const d of deployments) d.live = d.id === target;
          autoAssign = false; // Real Vercel behavior: rollback pauses auto-assignment.
          return { stdout: "Rolled back", stderr: "", exitCode: 0 };
        }
        if (call.args[0] === "deploy" && !call.args.includes("--prod")) {
          return {
            stdout: JSON.stringify({
              status: "ok",
              deployment: {
                id: "dpl_preview_1",
                url: "https://preview-1.example.com",
                readyState: "READY",
                target: null,
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (call.args[0] === "deploy" && call.args.includes("--prod")) {
          const id = "dpl_shipped_1";
          deployments.unshift(makeDeployment(id, clock.now().toISOString(), { live: autoAssign }));
          if (autoAssign) {
            for (const d of deployments) d.live = d.id === id;
          }
          return {
            stdout: JSON.stringify({
              status: "ok",
              deployment: { id, url: "https://shipped-1.example.com", readyState: "READY", target: "production" },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (call.args[0] === "promote") {
          const target = call.args[1]!;
          for (const d of deployments) d.live = d.id === target;
          autoAssign = true;
          return { stdout: "Promoted", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${call.args.join(" ")}`);
      });

      const vercel = createVercel({
        store,
        reader: makeReader(() => deployments),
        dryRun: false,
        run,
        now: clock.now,
      });
      const investigator = new FakeInvestigator();
      investigator.answers = [{
        cause: "Checkout reads a renamed setting.",
        evidence: [{ source: "logs", detail: "Missing setting" }],
        outcome: "fixed",
        branch: "fix/checkout-env",
        changes: "Read the new setting.",
      }];
      const messenger = new FakeMessenger();
      const pages = new FakePageCheck();
      const watch = new FakeWatch();
      const checks = new FakeChecks();

      const badSignal: Signal = {
        project: repo.project.name,
        kind: "errors",
        key: "errors:/api/checkout:missing",
        summary: "Checkout is failing",
        deploymentId: "dpl_bad",
        seenAt: clock.now().toISOString(),
        logs: [{ at: clock.now().toISOString(), level: "error", message: "Missing setting", deploymentId: "dpl_bad" }],
      };
      watch.signals = [badSignal];

      const deps = {
        projects: [repo.project],
        store,
        vercel,
        investigator,
        messenger,
        pages,
        watch: watch.watch,
        runChecks: checks.run,
        now: clock.now,
      };

      // Round 1: rolls back dpl_bad -> dpl_prev, investigates, previews fix, asks for approval.
      await tick(deps);
      const [incident] = store.list();
      assert.ok(incident);
      assert.equal(incident.state, "waiting_for_approval");
      assert.equal(incident.rolledBackTo, "dpl_prev");
      assert.equal(incident.previewUrl, "https://preview-1.example.com");

      // Person approves; problem stops once rolled back.
      watch.signals = [];
      store.decide(incident.id, "approve", clock.now());

      // Round 2: merges fix into main, deploys --prod, promotes because rollback paused auto-assign.
      clock.pass(2);
      await tick(deps);
      assert.equal(store.get(incident.id)!.state, "watching");
      assert.equal(git(repo.dir, "show", "main:app.txt"), "version=fixed");
      assert.equal(deployments.find((d) => d.live)?.id, "dpl_shipped_1");

      // Round 3: 10 quiet minutes later, incident resolves.
      clock.pass(10);
      await tick(deps);
      assert.equal(store.get(incident.id)!.state, "resolved");

      assert.equal(cliHistory.length, 4);
      assert.ok(cliHistory[0]!.startsWith("rollback dpl_prev"));
      assert.ok(cliHistory[1]!.startsWith("deploy --project"));
      assert.ok(cliHistory[2]!.startsWith("deploy --prod"));
      assert.ok(cliHistory[3]!.startsWith("promote dpl_shipped_1"));
    } finally {
      cleanupStore();
      repo.cleanup();
    }
  });
});

// The real loop and the real createVercel, with a live release that's broken.
function loopWorld(dryRun: boolean, run: RunCommand, previewOpens = false) {
  const clock = new Clock();
  const repo = createTestRepo();
  const { store, cleanup } = makeStore();
  const deployments: Deployment[] = [
    makeDeployment("dpl_bad", clock.ago(5), { live: true }),
    makeDeployment("dpl_prev", clock.ago(60)),
  ];
  const investigator = new FakeInvestigator();
  investigator.answers = [{
    cause: "Checkout reads a renamed setting.",
    evidence: [{ source: "logs", detail: "Missing setting" }],
    outcome: "fixed",
    branch: "fix/checkout-env",
    changes: "Read the new setting.",
  }];
  const messenger = new FakeMessenger();
  const watch = new FakeWatch();
  const at = clock.now().toISOString();
  watch.signals = [{
    project: repo.project.name,
    kind: "errors",
    key: "errors:/api/checkout:missing",
    summary: "Checkout is failing",
    deploymentId: "dpl_bad",
    seenAt: at,
    logs: [{ at, level: "error", message: "Missing setting", deploymentId: "dpl_bad" }],
  }];
  const fetched: string[] = [];
  const deps = {
    projects: [repo.project],
    store,
    vercel: createVercel({ store, reader: makeReader(() => deployments), dryRun, run, now: clock.now, log: () => {} }),
    investigator,
    messenger,
    pages: createPageCheck({
      fetch: async (url) => {
        fetched.push(String(url));
        if (previewOpens) return new Response("ok");
        throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
      },
    }),
    watch: watch.watch,
    runChecks: new FakeChecks().run,
    words: createWords({ dryRun }),
    now: clock.now,
  };
  return {
    clock, repo, store, deployments, investigator, messenger, watch, fetched,
    run: () => tick(deps),
    cleanup: () => {
      cleanup();
      repo.cleanup();
    },
  };
}

test("a dry run reaches fix ready, finishes after approval, and claims nothing changed", async () => {
  const w = loopWorld(true, async (_command, args) => {
    throw new Error(`A dry run must not run: vercel ${args.join(" ")}`);
  });
  try {
    const mainBefore = git(w.repo.dir, "rev-parse", "main");
    await w.run();
    const [waiting] = w.store.list();
    assert.equal(waiting!.state, "waiting_for_approval");
    assert.equal(waiting!.attempts, 1);
    assert.equal(waiting!.rolledBackTo, undefined);
    assert.ok(isPretend(waiting!.previewUrl));
    assert.match(w.messenger.sent.at(-1)!, /fix ready/);

    w.store.decide(waiting!.id, "approve", w.clock.now());
    await w.run();
    // Nothing was fixed, so the problem goes on being seen, long past every timeout.
    for (let i = 0; i < 4; i++) {
      w.clock.pass(20);
      w.watch.signals[0]!.seenAt = w.clock.now().toISOString(); // as the real watch does
      await w.run();
    }

    assert.equal(w.store.list().length, 1);
    const done = w.store.list()[0]!;
    assert.equal(done.state, "resolved");
    assert.equal(w.investigator.calls, 1);
    assert.deepEqual(w.fetched, []);
    assert.equal(git(w.repo.dir, "rev-parse", "main"), mainBefore);

    assert.equal(w.messenger.sent.length, 3);
    assert.ok(w.messenger.sent.every((text) => text.startsWith("[Dry run]")), w.messenger.sent.join("\n"));
    assert.match(w.messenger.sent.at(-1)!, /Nothing was shipped or changed/);
    const shown = [...w.messenger.sent, formatIncidentDetail(done, undefined)].join("\n");
    assert.doesNotMatch(shown, /Rolled back|Rolling back|Deployed a preview|Shipped|is live|didn't work|and healthy/);
    assert.match(shown, /Not shipped \(dry run\)/);
  } finally {
    w.cleanup();
  }
});

test("a production build that fails gets a second attempt, then the person", async () => {
  let builds = 0;
  const json = (id: string, readyState: string, target: string | null) =>
    JSON.stringify({ id, url: `${id}.example.com`, readyState, target });
  const w = loopWorld(false, async (_command, args) => {
    if (args[0] === "rollback") {
      for (const d of w.deployments) d.live = d.id === args[1];
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (!args.includes("--prod")) return { stdout: json("dpl_preview", "READY", null), stderr: "", exitCode: 0 };
    const id = `dpl_ship_${++builds}`;
    w.deployments.unshift(makeDeployment(id, w.clock.now().toISOString(), { state: "failed" }));
    return { stdout: json(id, "ERROR", "production"), stderr: "", exitCode: 1 };
  }, true);
  const failedBuild = (id: string): Signal => ({
    project: w.repo.project.name,
    kind: "deploy_failed",
    key: `build:${id}`,
    summary: "Production build failed",
    deploymentId: id,
    seenAt: w.clock.now().toISOString(),
    logs: [],
  });
  try {
    await w.run();
    for (const attempt of [1, 2]) {
      const [incident] = w.store.list();
      assert.equal(incident!.state, "waiting_for_approval");
      assert.equal(incident!.attempts, attempt);
      w.store.decide(incident!.id, "approve", w.clock.now());
      w.watch.signals = [];
      await w.run();
      w.watch.signals = [failedBuild(`dpl_ship_${attempt}`)];
      w.clock.pass(2);
      await w.run();
      assert.equal(w.store.list().length, 1, "our own failed build isn't a new incident");
    }
    assert.equal(w.store.list()[0]!.state, "needs_person");
    assert.equal(w.investigator.calls, 2);
    assert.ok(w.messenger.sent.some((text) => /didn't build in production.*Trying once more/s.test(text)));
    assert.ok(!w.messenger.sent.some((text) => /partway/.test(text)));
  } finally {
    w.cleanup();
  }
});
