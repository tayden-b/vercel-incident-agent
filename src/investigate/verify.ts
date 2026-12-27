// Checks a proposed fix branch before trusting it: the branch must be safe,
// exist, have commits on top of the starting commit, and never touch
// deployment settings, CI, secrets, or the evidence file.
import { execFileSync } from "node:child_process";
import { isSafeBranch } from "../rules.ts";
import { ANSWER_FILENAME, EVIDENCE_FILENAME } from "./prompt.ts";

export type PathCheckResult = { ok: true } | { ok: false; reason: string };

const DEPLOYMENT_FILES = new Set([
  "vercel.json",
  "vercel.ts",
  "vercel.mts",
  "vercel.cts",
  "vercel.js",
  "vercel.mjs",
  "vercel.cjs",
  "vercel.toml",
  ".vercelignore",
  "now.json",
  ".nowignore",
  "netlify.toml",
  "fly.toml",
  "render.yaml",
  "render.yml",
  "railway.json",
  "railway.toml",
  "wrangler.toml",
  "wrangler.json",
  "wrangler.jsonc",
  "firebase.json",
  ".firebaserc",
  "app.yaml",
  "procfile",
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  "incident.config.json",
]);

const CI_FILES = new Set([
  ".gitlab-ci.yml",
  ".gitlab-ci.yaml",
  ".travis.yml",
  ".azure-pipelines.yml",
  "azure-pipelines.yml",
  "jenkinsfile",
  "bitbucket-pipelines.yml",
]);

const CI_DIRS = new Set([
  ".github",
  ".circleci",
  ".buildkite",
  ".husky",
  ".githooks",
]);

const SECRET_FILES = new Set([
  ".env",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  ".dockercfg",
  ".htpasswd",
  "auth.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".secret", ".secrets"];
const SECRET_DATA_FILE_RE = /(^|[._-])(secrets?|credentials?|service-account)([._-].*)?\.(json|ya?ml|toml|ini|env|txt)$/;
const PRIVATE_KEY_PATTERN = "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----";
const PRIVATE_KEY_HEADER_RE = /^\+(?!\+\+ ).*-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/m;

export function checkForbiddenPath(
  filePath: string,
  evidenceFile = EVIDENCE_FILENAME,
): PathCheckResult {
  // Normalize separators and case so macOS case-insensitive paths are caught too.
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const lower = normalized.toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  const base = segments.at(-1) ?? "";
  const evidenceLower = evidenceFile.toLowerCase();

  if (base === evidenceLower || base === ANSWER_FILENAME) {
    return { ok: false, reason: `touched the investigation's evidence file or answer (${filePath})` };
  }

  if (segments.some((seg) => CI_DIRS.has(seg)) || CI_FILES.has(base)) {
    return { ok: false, reason: `touched CI configuration (${filePath})` };
  }

  if (
    segments.includes(".vercel") ||
    segments.includes(".terraform") ||
    base === ".gitmodules" ||
    DEPLOYMENT_FILES.has(base) ||
    base.startsWith("dockerfile.") ||
    base.endsWith(".dockerfile") ||
    base.startsWith("docker-compose.") ||
    base.endsWith(".tf") ||
    base.endsWith(".tfvars") ||
    base.endsWith(".tfstate") ||
    base.includes(".tfstate.")
  ) {
    return { ok: false, reason: `touched deployment settings (${filePath})` };
  }

  if (
    segments.includes(".docker") ||
    segments.includes(".ssh") ||
    SECRET_FILES.has(base) ||
    base.startsWith(".env.") ||
    SECRET_EXTENSIONS.some((ext) => base.endsWith(ext)) ||
    SECRET_DATA_FILE_RE.test(base)
  ) {
    return { ok: false, reason: `touched secrets or environment files (${filePath})` };
  }

  return { ok: true };
}

export function verifyFixBranch(
  repoPath: string,
  baseCommit: string,
  branch: string,
  evidenceFile = EVIDENCE_FILENAME,
): void {
  if (!isSafeBranch(branch)) {
    throw new Error(`Refused fix branch "${branch}": not a safe fix branch name.`);
  }

  const ref = `refs/heads/${branch}`;
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", repoPath, ...args], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });

  try {
    git("rev-parse", "--verify", "--quiet", ref);
  } catch {
    throw new Error(`Fix branch "${branch}" does not exist.`);
  }

  try {
    git("merge-base", "--is-ancestor", baseCommit, ref);
  } catch {
    throw new Error(`Fix branch "${branch}" is not based on the starting commit.`);
  }

  const commitCount = Number(git("rev-list", "--count", `${baseCommit}..${ref}`).trim());
  if (!Number.isInteger(commitCount) || commitCount < 1) {
    throw new Error(`Fix branch "${branch}" has no commits.`);
  }

  // Check every file touched by any commit on the branch (including renames and
  // files added then removed) so secrets or CI edits can't hide in history.
  const historyFiles = splitNullPaths(
    git("log", "-m", "--name-only", "--no-renames", "--pretty=format:", "-z", `${baseCommit}..${ref}`),
  );
  const netFiles = splitNullPaths(git("diff", "--name-only", "--no-renames", "-z", `${baseCommit}..${ref}`));

  if (netFiles.length === 0) {
    throw new Error(`Fix branch "${branch}" has no file changes.`);
  }

  const allTouched = new Set([...historyFiles, ...netFiles]);
  for (const filePath of allTouched) {
    const verdict = checkForbiddenPath(filePath, evidenceFile);
    if (!verdict.ok) {
      throw new Error(`Refused fix branch "${branch}": ${verdict.reason}.`);
    }
  }

  // A link could point anywhere on this Mac, and a preview might upload what's there.
  const modes = git("log", "-m", "--raw", "--no-renames", "--no-abbrev", "--pretty=format:", "-z", `${baseCommit}..${ref}`);
  if (/(^|\0|\n):\d{6} (120000|160000) /.test(modes)) {
    throw new Error(`Refused fix branch "${branch}": it adds a link or a submodule.`);
  }

  // Only fetch patch text for files whose diff actually mentions a private key header.
  const suspectKeyFiles = splitNullPaths(
    git("log", "-m", "--name-only", "--pretty=format:", "-z", "-G", PRIVATE_KEY_PATTERN, `${baseCommit}..${ref}`),
  );
  if (suspectKeyFiles.length > 0) {
    const addedPatch = git(
      "log", "-p", "-m", "--unified=0", "--no-ext-diff", `${baseCommit}..${ref}`, "--", ...new Set(suspectKeyFiles),
    );
    if (PRIVATE_KEY_HEADER_RE.test(addedPatch)) {
      throw new Error(`Refused fix branch "${branch}": added a private key to the repository.`);
    }
  }
}

function splitNullPaths(raw: string): string[] {
  return raw.split("\0").filter((entry) => entry.length > 0);
}
