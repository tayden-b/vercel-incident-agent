// A private copy of a repo at one commit, for code we don't trust. Unlike a
// worktree it shares nothing with the real repo, so writing to the copy can't
// change the real one, and the copy has no remotes, settings or other branches.
import { execFileSync } from "node:child_process";

export function copyRepo(from: string, commit: string, to: string, branch: string): void {
  assertNoAnswers(from, commit);
  const git = (...args: string[]) => execFileSync("git", ["-C", to, ...args], { stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", branch, to], { stdio: "pipe" });
  git("fetch", "-q", "--no-tags", from, commit);
  // Not a checkout: that runs hooks, which could run a script from the commit.
  git("reset", "-q", "--hard", commit);
}

// The sandbox can't hide what's in the copy's own history, so a repo holding the
// practice shop's answers isn't copied at all.
function assertNoAnswers(repo: string, commit: string): void {
  const found = execFileSync("git", [
    // Full history, or git skips a merged branch that added the answers and then
    // removed them again, though the copy would still hold them.
    "-C", repo, "log", "--full-history", "-1", "--format=%H", commit, "--",
    ":(glob)**/practice-app/ANSWERS.md", ":(glob)**/scripts/breaks.ts",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (found.trim()) {
    throw new Error("This repo holds the practice shop's answers, so nothing is run on it. Make a clean copy with `npm run copy-shop`.");
  }
}
