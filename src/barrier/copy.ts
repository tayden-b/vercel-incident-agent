// A private copy of a repo at one commit, for code we don't trust. Unlike a
// worktree it shares nothing with the real repo, so writing to the copy can't
// change the real one, and the copy has no remotes, settings or other branches.
import { execFileSync } from "node:child_process";

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

export function copyRepo(from: string, commit: string, to: string, branch: string): void {
  const git = (...args: string[]) => execFileSync("git", [...NO_HOOKS, "-C", to, ...args], { stdio: "pipe" });
  execFileSync("git", [...NO_HOOKS, "init", "-q", to], { stdio: "pipe" });
  git("fetch", "-q", "--no-tags", from, commit);
  git("checkout", "-q", "-b", branch, commit);
}
