import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { EVIDENCE_FILENAME } from "./prompt.ts";
import { checkForbiddenPath, verifyFixBranch } from "./verify.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function createRepo(): { dir: string; baseCommit: string; git: (...args: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), "investigate-verify-"));
  tempDirs.push(dir);

  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=tester",
        "-c",
        "user.email=tester@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { encoding: "utf8" },
    );

  git("init", "-q", "-b", "main");
  writeRepoFile(dir, "src/app.ts", "export const ok = true;\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial commit");
  const baseCommit = git("rev-parse", "HEAD").trim();
  return { dir, baseCommit, git };
}

function writeRepoFile(repoDir: string, relativePath: string, content: string): void {
  const fullPath = join(repoDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

describe("checkForbiddenPath", () => {
  test("blocks deployment settings, CI, secrets, and the evidence file", () => {
    const blocked: [string, RegExp][] = [
      ["vercel.json", /deployment settings/i],
      ["practice-app/vercel.json", /deployment settings/i],
      ["VERCEL.JSON", /deployment settings/i],
      ["vercel.ts", /deployment settings/i],
      ["practice-app/vercel.ts", /deployment settings/i],
      ["vercel.mts", /deployment settings/i],
      ["vercel.mjs", /deployment settings/i],
      ["vercel.toml", /deployment settings/i],
      [".vercel/project.json", /deployment settings/i],
      ["practice-app/.vercelignore", /deployment settings/i],
      ["Dockerfile", /deployment settings/i],
      ["infra/main.tf", /deployment settings/i],
      ["incident.config.json", /deployment settings/i],
      [".github/workflows/ci.yml", /CI configuration/i],
      [".GitHub/workflows/deploy.yml", /CI configuration/i],
      [".gitlab-ci.yml", /CI configuration/i],
      [".husky/pre-commit", /CI configuration/i],
      [".env", /secrets or environment/i],
      [".env.local", /secrets or environment/i],
      ["practice-app/.env.production", /secrets or environment/i],
      [".npmrc", /secrets or environment/i],
      ["certs/server.pem", /secrets or environment/i],
      ["keys/signing.key", /secrets or environment/i],
      ["config/secrets.json", /secrets or environment/i],
      ["google-credentials.json", /secrets or environment/i],
      [EVIDENCE_FILENAME, /evidence file/i],
    ];

    for (const [filePath, pattern] of blocked) {
      const verdict = checkForbiddenPath(filePath);
      assert.equal(verdict.ok, false, `expected ${filePath} to be blocked`);
      if (!verdict.ok) assert.match(verdict.reason, pattern);
    }
  });

  test("allows ordinary application source and test files", () => {
    const allowed = [
      "src/app.ts",
      "practice-app/app/api/checkout/route.ts",
      "practice-app/lib/env.ts",
      "practice-app/lib/secrets.ts",
      "practice-app/package.json",
      "README.md",
    ];

    for (const filePath of allowed) {
      assert.deepEqual(checkForbiddenPath(filePath), { ok: true }, `expected ${filePath} to be allowed`);
    }
  });
});

describe("verifyFixBranch", () => {
  test("accepts a safe branch with a code-only commit", () => {
    const { dir, baseCommit, git } = createRepo();
    git("switch", "-q", "-c", "fix/checkout-1");
    writeRepoFile(dir, "src/app.ts", "export const ok = true; // fixed\n");
    git("add", "src/app.ts");
    git("commit", "-q", "-m", "fix checkout bug");
    git("switch", "-q", "main");

    assert.doesNotThrow(() => verifyFixBranch(dir, baseCommit, "fix/checkout-1"));
  });

  test("rejects unsafe branch names, missing branches, and branches with no commits", () => {
    const { dir, baseCommit, git } = createRepo();

    assert.throws(() => verifyFixBranch(dir, baseCommit, "main"), /not a safe fix branch/i);
    assert.throws(() => verifyFixBranch(dir, baseCommit, "-weird"), /not a safe fix branch/i);
    assert.throws(() => verifyFixBranch(dir, baseCommit, "fix/does-not-exist"), /does not exist/i);

    git("branch", "fix/empty");
    assert.throws(() => verifyFixBranch(dir, baseCommit, "fix/empty"), /has no commits/i);
  });

  test("rejects branches that touch CI, deployment settings, secrets, or evidence", () => {
    const cases: [string, string, RegExp][] = [
      ["fix/ci", ".github/workflows/ci.yml", /CI configuration/i],
      ["fix/vercel-json", "practice-app/vercel.json", /deployment settings/i],
      ["fix/vercel-ts", "vercel.ts", /deployment settings/i],
      ["fix/env", ".env.local", /secrets or environment/i],
      ["fix/evidence", EVIDENCE_FILENAME, /evidence file/i],
    ];

    for (const [branch, file, pattern] of cases) {
      const { dir, baseCommit, git } = createRepo();
      git("switch", "-q", "-c", branch);
      writeRepoFile(dir, file, "bad\n");
      git("add", "-f", file);
      git("commit", "-q", "-m", `touch ${file}`);
      git("switch", "-q", "main");

      assert.throws(() => verifyFixBranch(dir, baseCommit, branch), pattern);
    }
  });

  test("rejects a secret added in commit 1 even if deleted in commit 2", () => {
    const { dir, baseCommit, git } = createRepo();
    git("switch", "-q", "-c", "fix/hidden-secret");
    writeRepoFile(dir, ".env", "API_KEY=secret\n");
    git("add", ".env");
    git("commit", "-q", "-m", "accidentally add env");
    git("rm", "-q", ".env");
    writeRepoFile(dir, "src/app.ts", "export const ok = true; // cover\n");
    git("add", "src/app.ts");
    git("commit", "-q", "-m", "remove env and change app");
    git("switch", "-q", "main");

    assert.throws(() => verifyFixBranch(dir, baseCommit, "fix/hidden-secret"), /secrets or environment/i);
  });

  test("rejects a hardcoded private key added inside a source file", () => {
    const { dir, baseCommit, git } = createRepo();
    git("switch", "-q", "-c", "fix/private-key");
    const fakePem = ["-----BEGIN PRIVATE KEY-----", "not-a-real-key", "-----END PRIVATE KEY-----"].join("\n");
    writeRepoFile(dir, "src/app.ts", `export const key = \`${fakePem}\`;\n`);
    git("add", "src/app.ts");
    git("commit", "-q", "-m", "embed key");
    git("switch", "-q", "main");

    assert.throws(() => verifyFixBranch(dir, baseCommit, "fix/private-key"), /private key/i);
  });
});
