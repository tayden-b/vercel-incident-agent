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

// Finds the main branch and, when there's a remote, fetches it. Only the
// remote-tracking ref moves; the person's own branches and files don't. What the
// local branch tracks is the person's business and says nothing about what's deployed.
export function fetchMain(repoPath: string, override?: string): MainBranch {
  const branch = detectMainBranch(repoPath, override);
  assertSafeBranchRef(branch);

  const remotes = git(repoPath, ["remote"]).split("\n").filter(Boolean);
  if (remotes.length === 0) return { branch, ref: `refs/heads/${branch}` };
  if (!remotes.includes("origin") && remotes.length > 1) {
    throw new Error(`${repoPath} has several remotes and none is called origin, so I can't tell which is deployed.`);
  }
  const remote = remotes.includes("origin") ? "origin" : remotes[0]!;
  assertSafeRemoteArg(remote, "remote");
  const remoteRef = `refs/heads/${branch}`;
  const ref = `refs/remotes/${remote}/${branch}`;

  try {
    gitOverNetwork(repoPath, ["fetch", "--no-tags", remote, `+${remoteRef}:${ref}`]);
  } catch (error) {
    throw new Error(`Could not fetch "${branch}" from "${remote}": ${gitErrorDetail(error)}`);
  }
  return { branch, ref, remote, remoteRef };
}

// Remembers which commit the preview was made from. That's what the person looks
// at, so it's the only thing that may ship, wherever the branch goes afterwards.
export function rememberPreviewed(repoPath: string, branch: string, commit: string): void {
  git(repoPath, ["update-ref", previewedRef(branch), commit]);
}

export function previewedCommit(repoPath: string, branch: string): string {
  if (!refExists(repoPath, previewedRef(branch))) {
    throw new Error(`"${branch}" was never previewed, so nobody has seen what it would ship.`);
  }
  return revParse(repoPath, previewedRef(branch));
}

const previewedRef = (branch: string): string => `refs/incident-agent/previewed/${branch}`;

// Merges the fix onto the remote's main branch and pushes the result. Whatever is
// in the local branch is neither sent nor touched.
//
// The push runs this computer's Git hooks, so a scanner that looks for secrets
// still sees everything that's sent. Those hooks may also run scripts they find in
// the files checked out (.husky, say), so the fix's files are never checked out here.
// `branch` only names the commit in messages.
export function mergeAndPush(repoPath: string, commit: string, branch: string, main: MainBranch): MergeResult {
  const { remote, remoteRef } = main;
  if (!remote || !remoteRef) throw new Error(`${repoPath} has no remote to push to.`);

  const alreadyMerged = isAncestor(repoPath, commit, main.ref);
  const merged = alreadyMerged ? revParse(repoPath, main.ref) : merge(repoPath, main.ref, commit, branch, main.branch);
  try {
    gitOverNetwork(repoPath, ["push", remote, `${merged}:${remoteRef}`]);
  } catch (error) {
    throw new Error(`Could not push "${main.branch}" to "${remote}": ${gitErrorDetail(error)}`);
  }
  return { mainBranch: main.branch, commit: merged, alreadyMerged };
}

// For a repo with no remote: merges the fix into the local main branch, so the
// next deploy doesn't undo it. Refuses if the person has main checked out,
// because that would change the files they're working on.
export function mergeIntoMain(repoPath: string, commit: string, branch: string, mainBranch: string): MergeResult {
  const mainRef = `refs/heads/${mainBranch}`;
  if (!refExists(repoPath, mainRef)) {
    throw new Error(`Main branch "${mainBranch}" does not exist in ${repoPath}.`);
  }
  if (isAncestor(repoPath, commit, mainRef)) {
    return { mainBranch, commit: revParse(repoPath, mainRef), alreadyMerged: true };
  }
  if (tryGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]) === mainBranch) {
    throw new Error(
      `Refused to merge into ${mainBranch}: it's checked out and there's no remote, so your files would change. `
      + `Merge ${branch} yourself, or switch branches first next time.`,
    );
  }

  const before = revParse(repoPath, mainRef);
  const merged = merge(repoPath, before, commit, branch, mainBranch);
  // Only if nobody has moved it meanwhile.
  git(repoPath, ["update-ref", "-m", `merge ${branch}`, mainRef, merged, before]);
  return { mainBranch, commit: merged, alreadyMerged: false };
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
    checkOut(repoPath, commit, tempDir);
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

// Makes the merge commit without checking anything out, and returns it.
function merge(repoPath: string, onto: string, commit: string, branch: string, mainBranch: string): string {
  const base = revParse(repoPath, onto);
  if (isAncestor(repoPath, base, commit)) return commit; // nothing to combine
  try {
    const tree = git(repoPath, ["merge-tree", "--write-tree", "--no-messages", base, commit]).trim();
    return git(repoPath, ["commit-tree", tree, "-p", base, "-p", commit, "-m", `Merge branch '${branch}'`]).trim();
  } catch (error) {
    // It lists the files that clash.
    const clash = (error as { status?: number }).status === 1;
    throw new Error(`Could not merge "${branch}" into "${mainBranch}": ${clash ? "they change the same lines" : gitErrorDetail(error)}`);
  }
}

// Checks out a commit in a new worktree. `reset` runs no hooks, where a plain
// checkout could run a script from the commit itself, outside the barrier.
function checkOut(repoPath: string, commit: string, dir: string): void {
  git(repoPath, ["worktree", "add", "--detach", "--no-checkout", dir, commit]);
  git(dir, ["reset", "-q", "--hard"]);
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
