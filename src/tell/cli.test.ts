import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Store, type StoredIncident } from "../store.ts";
import { runCli } from "./cli.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const folders: string[] = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tell-cli-test-"));
  folders.push(dir);
  return dir;
}

function sampleIncident(overrides: Partial<StoredIncident> = {}): StoredIncident {
  return {
    id: "shop-20261226120000-aa11",
    project: "shop",
    openedAt: "2026-12-26T12:00:00.000Z",
    state: "waiting_for_approval",
    attempts: 1,
    rolledBackTo: "dpl_old",
    previewUrl: "https://shop-preview.vercel.app",
    signal: {
      project: "shop",
      kind: "errors",
      key: "checkout-500",
      summary: "Checkout is failing",
      deploymentId: "dpl_new",
      seenAt: "2026-12-26T12:00:00.000Z",
      logs: [],
    },
    diagnosis: {
      cause: "Checkout reads a renamed setting.",
      evidence: [{ source: "logs", detail: "Missing PAYMENT_API_URL" }],
      outcome: "fixed",
      branch: "fix/setting",
      changes: "Reads the new setting name.",
    },
    timeline: [
      { at: "2026-12-26T12:00:00.000Z", text: "Found: Checkout is failing" },
      { at: "2026-12-26T12:02:00.000Z", text: "Deployed a preview." },
    ],
    progress: { checked: true, outbox: [] },
    ...overrides,
  };
}

describe("runCli", () => {
  test("reports cleanly when no incidents exist (even before data folder is created)", () => {
    const missingDir = join(makeTempDir(), "does-not-exist-yet");
    const result = runCli(["list"], { dataDir: missingDir });
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /No incidents yet/);
    assert.equal(result.stderr, "");
  });

  test("lists incidents newest first with plain-English states and decision commands", () => {
    const dir = makeTempDir();
    const store = new Store(dir);
    store.save(
      sampleIncident({
        id: "shop-20261226100000-old1",
        openedAt: "2026-12-26T10:00:00.000Z",
        state: "resolved",
        previewUrl: undefined,
      }),
    );
    store.save(sampleIncident({ id: "shop-20261226120000-new2", openedAt: "2026-12-26T12:00:00.000Z" }));

    const result = runCli(["list"], { dataDir: dir });
    assert.equal(result.exitCode, 0);
    const newerPos = result.stdout.indexOf("shop-20261226120000-new2");
    const olderPos = result.stdout.indexOf("shop-20261226100000-old1");
    assert.ok(newerPos !== -1 && olderPos !== -1 && newerPos < olderPos, "newest incident should be listed first");
    assert.match(result.stdout, /\[waiting for approval\]/);
    assert.match(result.stdout, /npm run approve shop-20261226120000-new2/);
    assert.match(result.stdout, /npm run reject shop-20261226120000-new2/);
    assert.match(result.stdout, /Preview: https:\/\/shop-preview\.vercel\.app/);
  });

  test("shows full details, evidence, and timeline for a single incident", () => {
    const dir = makeTempDir();
    const store = new Store(dir);
    store.save(sampleIncident());

    const result = runCli(["list", "shop-20261226120000-aa11"], { dataDir: dir });
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /Branch: fix\/setting/);
    assert.match(result.stdout, /Evidence:/);
    assert.match(result.stdout, /Missing PAYMENT_API_URL/);
    assert.match(result.stdout, /Timeline:/);
    assert.match(result.stdout, /Deployed a preview\./);
  });

  test("approves a waiting incident and records decision.json", () => {
    const dir = makeTempDir();
    const store = new Store(dir);
    store.save(sampleIncident());
    const at = new Date("2026-12-26T12:05:00.000Z");

    const approved = runCli(["approve", "shop-20261226120000-aa11"], { dataDir: dir, now: () => at });
    assert.equal(approved.exitCode, 0);
    assert.match(approved.stdout, /Approved shop-20261226120000-aa11\./);
    assert.deepEqual(store.decision("shop-20261226120000-aa11"), {
      answer: "approve",
      attempt: 1,
      at: "2026-12-26T12:05:00.000Z",
    });

    // Listing now notes the recorded answer instead of prompting again.
    const listed = runCli(["list"], { dataDir: dir });
    assert.match(listed.stdout, /Answer recorded: approved/);

    // Approving a second time notes it was already recorded.
    const again = runCli(["approve", "shop-20261226120000-aa11"], { dataDir: dir, now: () => at });
    assert.equal(again.exitCode, 0);
    assert.match(again.stdout, /already recorded/);
  });

  test("rejects a waiting incident and records decision.json", () => {
    const dir = makeTempDir();
    const store = new Store(dir);
    store.save(sampleIncident());
    const at = new Date("2026-12-26T12:06:00.000Z");

    const rejected = runCli(["reject", "shop-20261226120000-aa11"], { dataDir: dir, now: () => at });
    assert.equal(rejected.exitCode, 0);
    assert.match(rejected.stdout, /Rejected shop-20261226120000-aa11\./);
    assert.deepEqual(store.decision("shop-20261226120000-aa11"), {
      answer: "reject",
      attempt: 1,
      at: "2026-12-26T12:06:00.000Z",
    });
  });

  test("returns helpful errors for missing id, bad id, missing incident, and non-waiting state", () => {
    const dir = makeTempDir();
    const store = new Store(dir);
    store.save(sampleIncident({ id: "shop-wait", state: "waiting_for_approval" }));
    store.save(sampleIncident({ id: "shop-done", state: "resolved" }));

    const noId = runCli(["approve"], { dataDir: dir });
    assert.equal(noId.exitCode, 1);
    assert.match(noId.stderr, /Usage: npm run approve <id>/);
    assert.match(noId.stderr, /shop-wait/);

    const badId = runCli(["approve", "../escape"], { dataDir: dir });
    assert.equal(badId.exitCode, 1);
    assert.match(badId.stderr, /isn't an incident id/);

    const missing = runCli(["reject", "shop-nope"], { dataDir: dir });
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /no incident called shop-nope/);

    const wrongState = runCli(["approve", "shop-done"], { dataDir: dir });
    assert.equal(wrongState.exitCode, 1);
    assert.match(wrongState.stderr, /isn't waiting for an answer/);
  });
});

describe("npm run scripts", () => {
  test("npm run incidents, approve, and reject work end-to-end against an isolated data folder", () => {
    const dir = makeTempDir();
    const store = new Store(dir);
    store.save(sampleIncident({ id: "shop-approve-me" }));
    store.save(sampleIncident({ id: "shop-reject-me" }));

    const env = { ...process.env, INCIDENT_DATA_DIR: dir };

    const listRun = spawnSync("npm", ["run", "--silent", "incidents"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    assert.equal(listRun.status, 0, listRun.stderr);
    assert.match(listRun.stdout, /shop-approve-me/);
    assert.match(listRun.stdout, /shop-reject-me/);

    const approveRun = spawnSync("npm", ["run", "--silent", "approve", "shop-approve-me"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    assert.equal(approveRun.status, 0, approveRun.stderr);
    assert.match(approveRun.stdout, /Approved shop-approve-me/);
    assert.equal(store.decision("shop-approve-me")?.answer, "approve");

    const rejectRun = spawnSync("npm", ["run", "--silent", "reject", "shop-reject-me"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    assert.equal(rejectRun.status, 0, rejectRun.stderr);
    assert.match(rejectRun.stdout, /Rejected shop-reject-me/);
    assert.equal(store.decision("shop-reject-me")?.answer, "reject");
  });
});
