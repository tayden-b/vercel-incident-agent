import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Project } from "../types.ts";
import {
  createVercelReader,
  MAX_BUILD_LOG_LINES,
  MAX_ERROR_LOG_LINES,
  MAX_LINE_CHARS,
  runCommand,
  type CommandResult,
  type RunCommand,
} from "./vercel.ts";

const samplesDir = join(dirname(fileURLToPath(import.meta.url)), "samples");
const sample = (name: string): string => readFileSync(join(samplesDir, name), "utf8");

const project: Project = {
  name: "practice-shop",
  path: "/tmp/nonexistent-worktree-example",
  root: "practice-app",
  vercelProject: "practice-shop",
  url: "https://shop.example.com",
  pages: ["/", "/api/health"],
  checks: ["npm run check"],
};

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

describe("VercelReader.deployments", () => {
  // Answers the list, and says which deployment the production address points at.
  const answers = (list: string, live = "dpl_prod_ready_002") => mockRunner((call) => ({
    stdout: call.args[1]!.startsWith("/v13/")
      ? JSON.stringify({ id: live, url: `${live}.example.com`, readyState: "READY", target: "production", createdAt: 1_700_000_000_000 })
      : list,
    stderr: "",
    exitCode: 0,
  }));

  test("parses sample deployments newest-first and passes explicit project arg", async () => {
    const { run, calls } = answers(sample("deployments.json"));
    const reader = createVercelReader({ run, timeoutMs: 12_000, scope: "example-team" });

    const list = await reader.deployments(project);

    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.args[1], "/v13/deployments/shop.example.com");
    assert.equal(calls[0]!.command, "vercel");
    assert.deepEqual(calls[0]!.args, [
      "api",
      "/v7/deployments?projectId=practice-shop&target=production&limit=100",
      "--raw",
      "--non-interactive",
      "--scope",
      "example-team",
    ]);
    assert.equal(calls[0]!.timeoutMs, 12_000);
    // Unlinked / non-existent worktree path isn't passed as cwd.
    assert.equal(calls[0]!.cwd, undefined);

    assert.deepEqual(
      list.map((d) => ({ id: d.id, state: d.state, target: d.target, url: d.url })),
      [
        {
          id: "dpl_preview_003",
          state: "failed",
          target: "preview",
          url: "https://practice-shop-pr-42.example.com",
        },
        {
          id: "dpl_prod_ready_002",
          state: "ready",
          target: "production",
          url: "https://practice-shop-prod-002.example.com",
        },
        {
          id: "dpl_prod_ready_001",
          state: "ready",
          target: "production",
          url: "https://practice-shop-prod-001.example.com",
        },
      ],
    );
    assert.equal(list[1]!.commit, "9f8e7d6c5b4a3210fedcba9876543210abcdef12");
    assert.equal(list[1]!.message, "Update checkout copy\n\nMinor wording tweak.");
  });

  test("leaves out cancelled, blocked and still-uploading deployments", async () => {
    const entry = (uid: string, state: string, url: string | null = "a.example.com") =>
      ({ uid, url, state, target: "production", created: 1767268800000 });
    const deployments = [
      entry("dpl_skipped", "CANCELED"),
      entry("dpl_blocked", "BLOCKED"),
      entry("dpl_uploading", "INITIALIZING", null),
      entry("dpl_live", "READY"),
    ];
    const { run } = answers(JSON.stringify({ deployments }), "dpl_live");

    const list = await createVercelReader({ run }).deployments(project);
    assert.deepEqual(list.map((d) => d.id), ["dpl_live"]);
  });

  test("marks the version visitors get, which after a rollback isn't the newest", async () => {
    const list = await createVercelReader({ run: answers(sample("deployments.json"), "dpl_prod_ready_001").run }).deployments(project);
    assert.deepEqual(list.filter((d) => d.live).map((d) => d.id), ["dpl_prod_ready_001"]);
  });

  test("adds the live version when it's too old to be on the list", async () => {
    const list = await createVercelReader({ run: answers(sample("deployments-empty.json"), "dpl_old").run }).deployments(project);
    assert.deepEqual(list.map((d) => [d.id, d.live]), [["dpl_old", true]]);
  });

  test("throws when it can't tell which version is live", async () => {
    const { run } = mockRunner((call) => call.args[1]!.startsWith("/v13/")
      ? { stdout: "", stderr: "Error: not found", exitCode: 1 }
      : { stdout: sample("deployments.json"), stderr: "", exitCode: 0 });
    await assert.rejects(() => createVercelReader({ run }).deployments(project), /not found/);
  });

  test("rejects empty stdout, malformed JSON, missing fields, and CLI failure", async () => {
    const cases: CommandResult[] = [
      { stdout: "", stderr: "", exitCode: 0 },
      { stdout: "not json", stderr: "", exitCode: 0 },
      { stdout: JSON.stringify({ nope: [] }), stderr: "", exitCode: 0 },
      { stdout: JSON.stringify({ deployments: [{ url: "a.example.com", state: "READY", createdAt: 1 }] }), stderr: "", exitCode: 0 },
      { stdout: JSON.stringify({ deployments: [{ id: "dpl_1", url: "a.example.com", state: "WEIRD", createdAt: 1 }] }), stderr: "", exitCode: 0 },
      { stdout: "", stderr: "Error: Not authorized", exitCode: 1 },
    ];

    for (const result of cases) {
      const good = answers("").run;
      const reader = createVercelReader({ run: async (c, args, o) => (args[1]!.startsWith("/v13/") ? good(c, args, o) : result) });
      await assert.rejects(() => reader.deployments(project));
    }
  });

  test("rejects unsafe project names that could be parsed as flags", async () => {
    const reader = createVercelReader({
      run: async () => {
        throw new Error("should not be called");
      },
    });
    await assert.rejects(
      () => reader.deployments({ ...project, vercelProject: "--all" }),
      /Invalid vercelProject/,
    );
  });
});

describe("VercelReader.buildLogs", () => {
  test("parses failed deployment build logs even when vercel inspect exits with code 1", async () => {
    const { run, calls } = mockRunner(() => ({
      stdout: sample("build-logs-failed.json"),
      stderr: "",
      // Real Vercel CLI 59.5.0 exits 1 for ERROR deployments after writing JSON logs.
      exitCode: 1,
    }));
    const reader = createVercelReader({ run });

    const logs = await reader.buildLogs(project, "dpl_prod_failed_004");

    assert.deepEqual(calls[0]!.args, [
      "inspect",
      "dpl_prod_failed_004",
      "--logs",
      "--json",
      "--non-interactive",
    ]);
    assert.equal(logs.length, 5);
    assert.equal(logs[2]!.level, "warning");
    assert.equal(logs[3]!.level, "error");
    assert.equal(logs[3]!.deploymentId, "dpl_prod_failed_004");
    // ANSI color codes are stripped.
    assert.ok(!logs[3]!.message.includes("\u001b["));
    assert.match(logs[3]!.message, /Type error: Property 'priceCents'/);
  });

  test("throws when vercel inspect fails or warns that build logs could not be read", async () => {
    const authFail = createVercelReader({
      run: async () => ({ stdout: "", stderr: "Error: Deployment not found", exitCode: 1 }),
    });
    await assert.rejects(() => authFail.buildLogs(project, "dpl_missing"), /Deployment not found/);

    const readFail = createVercelReader({
      run: async () => ({
        stdout: "[]",
        stderr: "WARN! Failed to read build logs: Error: network timeout",
        exitCode: 1,
      }),
    });
    await assert.rejects(() => readFail.buildLogs(project, "dpl_broken"), /Failed to read build logs/);

    const malformed = createVercelReader({
      run: async () => ({ stdout: "[not valid json", stderr: "", exitCode: 1 }),
    });
    await assert.rejects(() => malformed.buildLogs(project, "dpl_bad"), /Malformed JSON/);
  });

  test("truncates huge build logs by keeping the tail and capping long messages", async () => {
    const hugeCount = MAX_BUILD_LOG_LINES + 50;
    const hugeEvents = Array.from({ length: hugeCount }, (_, i) => ({
      type: "stdout",
      created: 1767269400000 + i * 1000,
      deploymentId: "dpl_huge",
      level: i === hugeCount - 1 ? "error" : "info",
      text: i === hugeCount - 1 ? `Final error: ${"x".repeat(MAX_LINE_CHARS + 500)}` : `Step ${i}`,
    }));

    const reader = createVercelReader({
      run: async () => ({ stdout: JSON.stringify(hugeEvents), stderr: "", exitCode: 1 }),
    });

    const logs = await reader.buildLogs(project, "dpl_huge");
    assert.equal(logs.length, MAX_BUILD_LOG_LINES);
    // Kept the tail (including the final error line).
    assert.equal(logs[0]!.message, "Step 50");
    assert.equal(logs.at(-1)!.level, "error");
    assert.ok(logs.at(-1)!.message.length <= MAX_LINE_CHARS);
    assert.ok(logs.at(-1)!.message.endsWith("… [truncated]"));
  });
});

describe("VercelReader.errorLogs", () => {
  test("parses JSONL sample, passes flags, filters by since, and maps fatal to error", async () => {
    const { run, calls } = mockRunner(() => ({
      stdout: sample("error-logs.jsonl"),
      stderr: "",
      exitCode: 0,
    }));
    const since = new Date(1767268800000);
    const reader = createVercelReader({ run });

    const logs = await reader.errorLogs(project, since);

    assert.deepEqual(calls[0]!.args, [
      "logs",
      "--project",
      "practice-shop",
      "--environment",
      "production",
      "--level",
      "error",
      "--level",
      "fatal",
      "--since",
      since.toISOString(),
      "--json",
      "--non-interactive",
    ]);

    // req_old_0001 (1767268200000) is before `since` and filtered out.
    assert.equal(logs.length, 3);
    assert.equal(logs[0]!.path, "/api/search?q=mug");
    assert.equal(logs[0]!.status, 200);
    assert.equal(logs[0]!.level, "error");
    assert.equal(logs[0]!.message, "Search is slow: took 142ms (limit 100ms)");
    assert.equal(logs[2]!.path, "/api/checkout");
    assert.equal(logs[2]!.status, 500);
    assert.equal(logs[2]!.level, "error");
    assert.equal(logs[2]!.message, "Checkout failed: Missing setting PAYMENTS_URL");
  });

  test("extracts multiple error logs per request and falls back to HTTP status when message is empty", async () => {
    const jsonl = [
      JSON.stringify({
        id: "req_multi",
        timestamp: 1767268850000,
        deploymentId: "dpl_live",
        level: "error",
        message: "First error",
        requestMethod: "POST",
        requestPath: "/api/checkout",
        responseStatusCode: 500,
        logs: [
          { level: "info", message: "Starting" },
          { level: "error", message: "First error" },
          { level: "error", message: "Second error" },
        ],
      }),
      JSON.stringify({
        id: "req_empty_msg",
        timestamp: 1767268860000,
        deploymentId: "dpl_live",
        level: "info",
        message: "",
        requestMethod: "GET",
        requestPath: "/api/health",
        responseStatusCode: 502,
        logs: [],
      }),
      JSON.stringify({
        id: "req_ok_info",
        timestamp: 1767268870000,
        deploymentId: "dpl_live",
        level: "info",
        message: "Healthy request",
        requestMethod: "GET",
        requestPath: "/api/health",
        responseStatusCode: 200,
        logs: [{ level: "info", message: "Healthy request" }],
      }),
    ].join("\n");

    const reader = createVercelReader({
      run: async () => ({ stdout: jsonl, stderr: "", exitCode: 0 }),
    });
    const logs = await reader.errorLogs(project, new Date(1767268800000));
    assert.deepEqual(
      logs.map((l) => ({ message: l.message, status: l.status, path: l.path })),
      [
        { message: "First error", status: 500, path: "/api/checkout" },
        { message: "Second error", status: 500, path: "/api/checkout" },
        { message: "HTTP 502 on GET /api/health", status: 502, path: "/api/health" },
      ],
    );
  });

  // Seen on real Vercel: a function that couldn't load one of its files.
  test("finds a crash that Vercel logs as info, and counts each request once", async () => {
    const row = (id: string, level: string, message: string) => JSON.stringify({
      id, timestamp: 1767268850000, deploymentId: "dpl_live", level, message, requestMethod: "POST",
      requestPath: "/api/charge", responseStatusCode: 500, logs: [{ level, message }],
    });
    const logged = row("req_logged", "error", "Checkout failed");
    const crash = row("req_crash", "info", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module");
    const { run } = mockRunner(({ args }) => ({
      stdout: args.includes("--status-code") ? `${logged}\n${crash}` : logged,
      stderr: "",
      exitCode: 0,
    }));

    const logs = await createVercelReader({ run }).errorLogs(project, new Date(1767268800000));
    assert.deepEqual(logs.map((l) => [l.level, l.message]), [
      ["error", "Checkout failed"],
      ["error", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module"],
    ]);
  });

  test("returns empty list when vercel logs outputs nothing", async () => {
    const reader = createVercelReader({
      run: async () => ({ stdout: "\n", stderr: "", exitCode: 0 }),
    });
    const logs = await reader.errorLogs(project, new Date("2026-01-01T12:00:00.000Z"));
    assert.deepEqual(logs, []);
  });

  test("throws on malformed JSONL, deployment_error payload, or non-zero exit", async () => {
    const badJson = createVercelReader({
      run: async () => ({ stdout: "{broken\n", stderr: "", exitCode: 0 }),
    });
    await assert.rejects(() => badJson.errorLogs(project, new Date(0)), /Malformed JSON/);

    const deployErr = createVercelReader({
      run: async () => ({
        stdout: `${JSON.stringify({ type: "deployment_error", message: "never reached READY" })}\n`,
        stderr: "",
        exitCode: 0,
      }),
    });
    await assert.rejects(() => deployErr.errorLogs(project, new Date(0)), /never reached READY/);

    const cliFail = createVercelReader({
      run: async () => ({ stdout: "", stderr: "Error: token expired", exitCode: 1 }),
    });
    await assert.rejects(() => cliFail.errorLogs(project, new Date(0)), /token expired/);
  });

  test("truncates huge error logs oldest-first and caps long messages", async () => {
    const total = MAX_ERROR_LOG_LINES + 40;
    const jsonl = Array.from({ length: total }, (_, i) =>
      JSON.stringify({
        id: `req_${i}`,
        timestamp: 1767268800000 + i * 1000,
        deploymentId: "dpl_live",
        level: "error",
        message: i === 0 ? `Boom: ${"y".repeat(MAX_LINE_CHARS + 500)}` : `Error #${i}`,
        requestPath: "/api/checkout",
        responseStatusCode: 500,
      }),
    ).join("\n");

    const reader = createVercelReader({
      run: async () => ({ stdout: jsonl, stderr: "", exitCode: 0 }),
    });

    const logs = await reader.errorLogs(project, new Date(1767268800000));
    assert.equal(logs.length, MAX_ERROR_LOG_LINES);
    assert.ok(logs[0]!.message.length <= MAX_LINE_CHARS);
    assert.ok(logs[0]!.message.endsWith("… [truncated]"));
    assert.equal(logs.at(-1)!.message, `Error #${MAX_ERROR_LOG_LINES - 1}`);
  });
});

describe("runCommand", () => {
  test("runs without shell interpolation and enforces timeouts", async () => {
    const ok = await runCommand(process.execPath, ["-e", "console.log(process.argv[1])", "$(echo pwned)"]);
    assert.equal(ok.exitCode, 0);
    // Proof that no shell evaluated $(echo pwned).
    assert.equal(ok.stdout.trim(), "$(echo pwned)");

    await assert.rejects(
      () => runCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 50 }),
      /timed out/,
    );
  });
});
