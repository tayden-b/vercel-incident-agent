// Git helpers for deploying a fix branch and merging/pushing an approved fix
// into the project's main branch without leaving stray worktrees or clobbering
// an in-progress user operation.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export type MergeResult = {
  mainBranch: string;
  commit: string;
  alreadyMerged: boolean;
};

export type PushResult =
  | { pushed: true; remote: string }
  | { pushed: false };

const PUSH_TIMEOUT_MS = 60_000;

const PENDING_GIT_PATHS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
] as const;

// Finds the project's main branch from origin/HEAD, or falls back to local
// main / master. An explicit override must already exist as a local branch.
export function detectMainBranch(repoPath: string, override?: string): string {
  if (override !== undefined) {
    assertSafeBranchRef(override);
    if (!localBranchExists(repoPath, override)) {
      throw new Error(`Main branch "${override}" does not exist in ${repoPath}.`);
    }
    return override;
  }

  const originHead = tryGit(repoPath, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead) {
    const candidate = originHead.replace(/^origin\//, "");
    if (candidate && localBranchExists(repoPath, candidate)) return candidate;
  }

  for (const name of ["main", "master"]) {
    if (localBranchExists(repoPath, name)) return name;
  }

  throw new Error(`Could not find the main branch in ${repoPath} (checked origin/HEAD, main, master).`);
}

// Merges a fix branch into the project's main branch so the next push doesn't
// undo the fix. Refuses if main is checked out with uncommitted edits or any
// unfinished git operation (such as a pending merge), and only aborts a merge
// that this call itself started.
export function mergeIntoMain(repoPath: string, branch: string, mainBranch: string): MergeResult {
  const fixRef = `refs/heads/${branch}`;
  const mainRef = `refs/heads/${mainBranch}`;

  if (!refExists(repoPath, fixRef)) {
    throw new Error(`Fix branch "${branch}" does not exist in ${repoPath}.`);
  }
  if (!refExists(repoPath, mainRef)) {
    throw new Error(`Main branch "${mainBranch}" does not exist in ${repoPath}.`);
  }

  if (isAncestor(repoPath, fixRef, mainRef)) {
    return { mainBranch, commit: revParse(repoPath, mainRef), alreadyMerged: true };
  }

  const currentBranch = tryGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (currentBranch === mainBranch) {
    const pending = findPendingOperation(repoPath);
    if (pending) {
      throw new Error(
        `Refused to merge into ${mainBranch}: ${repoPath} has an unfinished git operation (${pending}).`,
      );
    }
    const dirty = git(repoPath, ["status", "--porcelain"]).trim();
    if (dirty) {
      throw new Error(`Refused to merge into ${mainBranch}: ${repoPath} has uncommitted changes.`);
    }
    runMergeOrAbort(repoPath, fixRef, branch, mainBranch);
    return { mainBranch, commit: revParse(repoPath, mainRef), alreadyMerged: false };
  }

  // Main isn't checked out in repoPath, so merge in a temporary worktree for
  // main without disturbing whatever branch the user is on.
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "incident-merge-")));
  try {
    git(repoPath, ["worktree", "add", tempDir, mainBranch]);
    runMergeOrAbort(tempDir, fixRef, branch, mainBranch);
    return { mainBranch, commit: revParse(tempDir, "HEAD"), alreadyMerged: false };
  } finally {
    removeWorktree(repoPath, tempDir);
  }
}

// Pushes the merged main branch to its configured remote (or origin) when one
// exists, so pushes from other checkouts don't undo the fix. Local-only repos
// with no remote are a no-op.
export function pushMainIfRemote(repoPath: string, mainBranch: string): PushResult {
  assertSafeBranchRef(mainBranch);
  const configuredRemote = tryGit(repoPath, ["config", "--get", `branch.${mainBranch}.remote`]);
  let remote: string | undefined;

  if (configuredRemote) {
    remote = configuredRemote;
  } else if (tryGit(repoPath, ["remote", "get-url", "origin"])) {
    remote = "origin";
  }

  if (!remote) return { pushed: false };
  assertSafeRemoteArg(remote, "remote");

  const configuredMerge = tryGit(repoPath, ["config", "--get", `branch.${mainBranch}.merge`]);
  const remoteRef = configuredMerge?.startsWith("refs/heads/")
    ? configuredMerge
    : `refs/heads/${mainBranch}`;
  assertSafeRemoteArg(remoteRef, "remote ref");

  try {
    execFileSync("git", ["-C", repoPath, "push", remote, `refs/heads/${mainBranch}:${remoteRef}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: PUSH_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (error) {
    throw new Error(`Could not push "${mainBranch}" to "${remote}": ${gitErrorDetail(error)}`);
  }

  return { pushed: true, remote };
}

// Checks out a commit in a throwaway detached worktree and passes the app's
// deploy folder (respecting project.root) to fn, then always cleans up.
export async function withDetachedWorktree<T>(
  repoPath: string,
  ref: string,
  root: string | undefined,
  fn: (deployDir: string, commit: string) => Promise<T>,
): Promise<T> {
  const commit = revParse(repoPath, `${ref}^{commit}`);
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "incident-vercel-")));
  try {
    git(repoPath, ["worktree", "add", "--detach", tempDir, commit]);
    const deployDir = resolveDeployDir(tempDir, root);
    return await fn(deployDir, commit);
  } finally {
    removeWorktree(repoPath, tempDir);
  }
}

// Resolves project.root inside a worktree and ensures it cannot escape via ..
// or symlinks.
export function resolveDeployDir(worktreeDir: string, root?: string): string {
  const realRoot = realpathSync(worktreeDir);
  if (!root) return realRoot;

  const candidate = resolve(realRoot, root);
  const rel = relative(realRoot, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Project root "${root}" escapes the repository.`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`Project root "${root}" does not exist on that branch.`);
  }

  const realCandidate = realpathSync(candidate);
  const realRel = relative(realRoot, realCandidate);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error(`Project root "${root}" resolves outside the repository.`);
  }
  return realCandidate;
}

function findPendingOperation(cwd: string): string | undefined {
  for (const name of PENDING_GIT_PATHS) {
    const rawPath = tryGit(cwd, ["rev-parse", "--git-path", name]);
    if (rawPath && existsSync(resolve(cwd, rawPath))) {
      return name;
    }
  }
  return undefined;
}

function runMergeOrAbort(cwd: string, fixRef: string, branch: string, mainBranch: string): void {
  // Never abort a merge that was already in progress before we ran `git merge`.
  const hadMergeHead = refExists(cwd, "MERGE_HEAD");
  if (hadMergeHead) {
    throw new Error(`Refused to merge into ${mainBranch}: ${cwd} already has an unfinished merge.`);
  }

  try {
    git(cwd, ["merge", "--no-edit", fixRef]);
  } catch (error) {
    // Only abort the merge if this call created MERGE_HEAD.
    if (!hadMergeHead && refExists(cwd, "MERGE_HEAD")) {
      try {
        git(cwd, ["merge", "--abort"]);
      } catch {
        // Best-effort abort.
      }
    }
    throw new Error(`Could not merge "${branch}" into "${mainBranch}": ${gitErrorDetail(error)}`);
  }
}

function removeWorktree(repoPath: string, dir: string): void {
  try {
    git(repoPath, ["worktree", "remove", "--force", dir]);
  } catch {
    // Worktree was never added or already removed.
  }
  rmSync(dir, { recursive: true, force: true });
}

function localBranchExists(repoPath: string, branch: string): boolean {
  return refExists(repoPath, `refs/heads/${branch}`);
}

function refExists(repoPath: string, ref: string): boolean {
  try {
    execFileSync("git", ["-C", repoPath, "rev-parse", "--verify", "--quiet", ref], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function isAncestor(repoPath: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync("git", ["-C", repoPath, "merge-base", "--is-ancestor", ancestor, descendant], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function revParse(repoPath: string, ref: string): string {
  try {
    return git(repoPath, ["rev-parse", "--verify", ref]).trim();
  } catch (error) {
    throw new Error(`Could not resolve git ref "${ref}" in ${repoPath}: ${gitErrorDetail(error)}`);
  }
}

function tryGit(repoPath: string, args: string[]): string | undefined {
  try {
    return git(repoPath, args).trim() || undefined;
  } catch {
    return undefined;
  }
}

function git(repoPath: string, args: string[]): string {
  return execFileSync("git", ["-C", repoPath, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitErrorDetail(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    if (stderr) return stderr.slice(0, 300);
  }
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function assertSafeBranchRef(branch: string): void {
  if (!branch || branch.startsWith("-") || branch.includes("..") || /[\s\0]/.test(branch)) {
    throw new Error(`Invalid mainBranch: "${branch}"`);
  }
}

function assertSafeRemoteArg(value: string, label: string): void {
  if (!value || value.startsWith("-") || /[\s\0]/.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}
