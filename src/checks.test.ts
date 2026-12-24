import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runChecks } from "./checks.ts";
import { fakeProject } from "./fakes.ts";

const repo = mkdtempSync(join(tmpdir(), "incident-repo-"));
after(() => rmSync(repo, { recursive: true, force: true }));

const git = (...args: string[]) => execFileSync(
  "git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8" },
);
git("init", "-q", "-b", "main");
git("commit", "-q", "--allow-empty", "-m", "start");
git("switch", "-q", "-c", "fix/a");
writeFileSync(join(repo, "fixed.txt"), "yes");
git("add", ".");
git("commit", "-q", "-m", "fix");
git("switch", "-q", "main");

test("checks run on the fix branch, and the copy is cleaned up", async () => {
  const project = { ...fakeProject, path: repo, checks: ["test -f fixed.txt"] };
  assert.equal((await runChecks(project, "fix/a")).ok, true);
  assert.equal(git("worktree", "list").trim().split("\n").length, 1);
});

test("a failing command says which one and why", async () => {
  const project = { ...fakeProject, path: repo, checks: ["echo boom; exit 1"] };
  const result = await runChecks(project, "fix/a");
  assert.equal(result.ok, false);
  assert.match(result.detail, /exit 1.*boom/s);
});
