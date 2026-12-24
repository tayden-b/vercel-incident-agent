// Runs a project's own checks on a fix branch, in a throwaway copy of the repo.
// This is what the script trusts, not what Claude says it ran.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunChecks } from "./loop.ts";
import { isSafeBranch } from "./rules.ts";

const TIMEOUT_MS = 10 * 60_000;

export const runChecks: RunChecks = async (project, branch) => {
  if (!isSafeBranch(branch)) return { ok: false, detail: `"${branch}" isn't a safe fix branch` };

  const folder = mkdtempSync(join(tmpdir(), "incident-checks-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", project.path, ...args], { stdio: "pipe" });
  try {
    // Detached, so it works even if the branch is checked out somewhere else.
    git("worktree", "add", "--detach", folder, `refs/heads/${branch}`);
    for (const command of project.checks) {
      const result = await run(command, join(folder, project.root ?? "."));
      if (!result.ok) return { ok: false, detail: `${command}: ${result.detail}` };
    }
    return { ok: true, detail: "all checks passed" };
  } finally {
    try {
      git("worktree", "remove", "--force", folder);
    } catch {
      // It was never added.
    }
    rmSync(folder, { recursive: true, force: true });
  }
};

function run(command: string, cwd: string, timeout = TIMEOUT_MS): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    // Its own process group, so a timeout stops whatever the command started too.
    const child = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-300); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      process.kill(-child.pid!, "SIGKILL");
    }, timeout);

    const finish = (ok: boolean, detail: string) => {
      clearTimeout(timer);
      resolve({ ok, detail });
    };
    child.on("error", (error) => finish(false, error.message));
    child.on("close", (code) => finish(code === 0, timedOut ? "took too long" : tail));
  });
}
