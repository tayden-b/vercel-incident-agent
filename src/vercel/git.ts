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

// The branch the site is deployed from. `ref` is where its newest commit is:
// the remote's copy when there's a remote, otherwise the local branch.
export type MainBranch = {
  branch: string;
  ref: string;
  remote?: string;
  remoteRef?: string;
};

const NETWORK_TIMEOUT_MS = 60_000;

const PENDING_GIT_PATHS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
] as const;

// Finds the project's main branch from origin/HEAD, or falls back to main /
// master. An explicit override must already exist, here or on origin.
export function detectMainBranch(repoPath: string, override?: string): string {
  if (override !== undefined) {
    assertSafeBranchRef(override);
    if (!branchExists(repoPath, override)) {
      throw new Error(`Main branch "${override}" does not exist in ${repoPath}.`);
    }
    return override;
  }

  const originHead = tryGit(repoPath, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead) {
    const candidate = originHead.replace(/^origin\//, "");
    if (candidate && branchExists(repoPath, candidate)) return candidate;
  }

  for (const name of ["main", "master"]) {
    if (branchExists(repoPath, name)) return name;
  }

  throw new Error(`Could not find the main branch in ${repoPath} (checked origin/HEAD, main, master).`);
}

// For a repo with no remote: merges a fix branch into the local main branch, so
// the next deploy doesn't undo the fix. Refuses if main is checked out with uncommitted edits or any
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

// Finds the main branch and, when there's a remote, fetches it. Only the
// remote-tracking ref moves; the person's own branches and files don't.
export function fetchMain(repoPath: string, override?: string): MainBranch {
  const branch = detectMainBranch(repoPath, override);
  assertSafeBranchRef(branch);

  // "." means the branch tracks another local branch, so it isn't a remote.
  let remote = tryGit(repoPath, ["config", "--get", `branch.${branch}.remote`]);
  if (!remote || remote === ".") {
    remote = tryGit(repoPath, ["remote", "get-url", "origin"]) ? "origin" : undefined;
  }
  if (!remote) return { branch, ref: `refs/heads/${branch}` };
  assertSafeRemoteArg(remote, "remote");

  const configured = tryGit(repoPath, ["config", "--get", `branch.${branch}.merge`]);
  const remoteRef = configured?.startsWith("refs/heads/") ? configured : `refs/heads/${branch}`;
  assertSafeRemoteArg(remoteRef, "remote ref");
  const ref = `refs/remotes/${remote}/${remoteRef.slice("refs/heads/".length)}`;

  try {
    gitOverNetwork(repoPath, ["fetch", "--no-tags", remote, `+${remoteRef}:${ref}`]);
  } catch (error) {
    throw new Error(`Could not fetch "${branch}" from "${remote}": ${gitErrorDetail(error)}`);
  }
  return { branch, ref, remote, remoteRef };
}

// Merges the fix onto the remote's main branch in a throwaway worktree and
// pushes the result. Whatever is in the local branch is neither sent nor touched.
export function mergeAndPush(repoPath: string, branch: string, main: MainBranch): MergeResult {
  const { remote, remoteRef } = main;
  if (!remote || !remoteRef) throw new Error(`${repoPath} has no remote to push to.`);
  const fixRef = `refs/heads/${branch}`;
  if (!refExists(repoPath, fixRef)) {
    throw new Error(`Fix branch "${branch}" does not exist in ${repoPath}.`);
  }

  const alreadyMerged = isAncestor(repoPath, fixRef, main.ref);
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "incident-merge-")));
  try {
    git(repoPath, ["worktree", "add", "--detach", tempDir, main.ref]);
    if (!alreadyMerged) runMergeOrAbort(tempDir, fixRef, branch, main.branch);
    const commit = revParse(tempDir, "HEAD");
    try {
      gitOverNetwork(tempDir, ["push", remote, `HEAD:${remoteRef}`]);
    } catch (error) {
      throw new Error(`Could not push "${main.branch}" to "${remote}": ${gitErrorDetail(error)}`);
    }
    return { mainBranch: main.branch, commit, alreadyMerged };
  } finally {
    removeWorktree(repoPath, tempDir);
  }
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

function branchExists(repoPath: string, branch: string): boolean {
  return refExists(repoPath, `refs/heads/${branch}`) || refExists(repoPath, `refs/remotes/origin/${branch}`);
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

// Never stops to ask for a password, and gives up rather than hanging.
function gitOverNetwork(cwd: string, args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: NETWORK_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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
