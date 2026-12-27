// Some computers have Git hooks that scan every push for secrets, and those must
// always run. They may also run a repo's own scripts (.husky), which on a fix
// branch would be code nobody has read, outside the barrier. So: the scan
// happens, and nothing from the fix runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copyRepo } from "../barrier/copy.ts";
import { fetchMain, mergeAndPush, mergeIntoMain, withDetachedWorktree } from "./git.ts";

const HOOKS = ["pre-push", "pre-commit", "commit-msg", "prepare-commit-msg", "post-commit", "pre-merge-commit", "post-merge", "post-checkout", "post-rewrite"];

test("the computer's own hooks see every push, and nothing planted in a fix runs", async (t) => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "incident-hooks-")));
  const settings = process.env.GIT_CONFIG_GLOBAL;
  t.after(() => {
    if (settings === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = settings;
    rmSync(temp, { recursive: true, force: true });
  });
  const scanned = join(temp, "scanned");
  const escaped = join(temp, "escaped");
  const script = (file: string, text: string) => (writeFileSync(file, `#!/bin/sh\n${text}\n`), chmodSync(file, 0o755));

  // The computer's hooks: note what's pushed, then run the repo's own script.
  mkdirSync(join(temp, "hooks"));
  for (const name of HOOKS) {
    script(join(temp, "hooks", name), `
      [ ${name} = pre-push ] && cat >> "${scanned}"
      own="$(git rev-parse --show-toplevel)/.husky/${name}"
      [ -x "$own" ] && "$own"; exit 0`);
  }
  writeFileSync(join(temp, "gitconfig"), `[user]\nname = t\nemail = t@example.com\n[core]\nhooksPath = ${join(temp, "hooks")}\n`);
  process.env.GIT_CONFIG_GLOBAL = join(temp, "gitconfig");

  const repo = join(temp, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (file: string) => (writeFileSync(join(repo, file), file), git("add", "."), git("commit", "-qm", file));
  execFileSync("git", ["init", "-q", "--bare", join(temp, "remote.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  commit("start");
  git("remote", "add", "origin", join(temp, "remote.git"));
  git("push", "-q", "origin", "main");
  git("switch", "-q", "-c", "fix/a");
  mkdirSync(join(repo, ".husky"));
  for (const name of HOOKS) script(join(repo, ".husky", name), `echo ${name} >> "${escaped}"`);
  commit("fix");
  assert.ok(existsSync(escaped), "a planted script does run in an ordinary commit");
  git("switch", "-q", "main");
  commit("other work");
  git("push", "-q", "origin", "main");
  git("switch", "-q", "-c", "mine");
  rmSync(escaped, { force: true });
  rmSync(scanned);

  await withDetachedWorktree(repo, "refs/heads/fix/a", undefined, async (dir) => {
    assert.ok(existsSync(join(dir, ".husky", "pre-push")));
    assert.equal(execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }), "");
  });
  copyRepo(repo, git("rev-parse", "fix/a"), join(temp, "copy"), "fix/b");
  assert.ok(existsSync(join(temp, "copy", ".husky", "pre-push")));

  const { commit: merged } = mergeAndPush(repo, git("rev-parse", "fix/a"), "fix/a", fetchMain(repo));
  assert.equal(git("rev-parse", "origin/main"), merged);
  assert.equal(git("log", "-1", "--format=%s %ae", merged), "Merge branch 'fix/a' t@example.com");
  assert.deepEqual(git("ls-tree", "--name-only", merged).split("\n"), [".husky", "fix", "other work", "start"]);
  assert.ok(readFileSync(scanned, "utf8").includes(merged), "the push was scanned");

  // With no remote, main moves the same way.
  const local = git("rev-parse", "main");
  assert.notEqual(mergeIntoMain(repo, git("rev-parse", "fix/a"), "fix/a", "main").commit, local);
  assert.equal(git("status", "--porcelain"), "", "your own files don't change");

  assert.equal(existsSync(escaped), false, existsSync(escaped) ? readFileSync(escaped, "utf8") : "");
});
