// Runs a project's own checks on a fix branch, in a throwaway copy of the repo.
// This is what the script trusts, not what Claude says it ran.
//
// The checks run the fix branch's own code, so they run behind the barrier:
// they can't read your files or logins, can only download packages, and can't
// connect to anything running on this Mac.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyRepo } from "./barrier/copy.ts";
import { startProxy } from "./barrier/proxy.ts";
import { inside, scratch, type Walls } from "./barrier/sandbox.ts";
import type { RunChecks } from "./loop.ts";
import type { Project } from "./types.ts";
import { isSafeBranch } from "./rules.ts";

const TIMEOUT_MS = 10 * 60_000;
const INSTALL_MS = 3 * 60_000;
// Where `npm ci` gets packages from. Nothing else is reachable.
const HOSTS = ["registry.npmjs.org"];

export const runChecks: RunChecks = async (project, branch) => {
  if (!isSafeBranch(branch)) return { ok: false, detail: `"${branch}" isn't a safe fix branch` };

  const folder = realpathSync(mkdtempSync(join(tmpdir(), "incident-checks-")));
  const proxy = await startProxy(HOSTS);
  const home = scratch(proxy.url);
  try {
    const commit = execFileSync("git", ["-C", project.path, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`], {
      encoding: "utf8", stdio: "pipe",
    }).trim();
    copyRepo(project.path, commit, folder, branch);
    const walls: Walls = { write: [folder, home.dir], proxyPort: proxy.port };
    for (const command of project.checks) {
      const result = await run(walls, command, join(folder, project.root ?? "."), home.env);
      if (!result.ok) return { ok: false, detail: `${command}: ${result.detail}` };
    }
    return { ok: true, detail: "all checks passed" };
  } finally {
    proxy.close();
    home.remove();
    rmSync(folder, { recursive: true, force: true });
  }
};

// Installs the packages in a copy before Claude gets it, and keeps the downloads
// beside it. Claude has no internet, and with these it can still run the checks,
// `npm ci` included. False when that didn't work; Claude then goes without.
export async function installPackages(project: Project, copy: string, cache: string): Promise<boolean> {
  const app = join(copy, project.root ?? ".");
  if (!existsSync(join(app, "package-lock.json"))) return false;
  mkdirSync(cache);
  appendFileSync(join(copy, ".git", "info", "exclude"), "\nnode_modules/\n"); // never part of a fix
  const proxy = await startProxy(HOSTS);
  const home = scratch(proxy.url);
  try {
    const walls: Walls = { write: [copy, cache, home.dir], proxyPort: proxy.port };
    return (await run(walls, "npm ci --no-audit --no-fund", app, { ...home.env, npm_config_cache: cache }, INSTALL_MS)).ok;
  } finally {
    proxy.close();
    home.remove();
  }
}

function run(
  walls: Walls, line: string, cwd: string, env: Record<string, string>, timeout = TIMEOUT_MS,
): Promise<{ ok: boolean; detail: string }> {
  const [command, args] = inside(walls, "/bin/sh", ["-c", line]);
  return new Promise((resolve) => {
    // Its own process group, so what the command started can be stopped too.
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-300); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);

    const stop = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeout);

    const finish = (ok: boolean, detail: string) => {
      clearTimeout(timer);
      resolve({ ok, detail });
    };
    child.on("error", (error) => finish(false, error.message));
    child.on("exit", stop); // Nothing keeps running after its check.
    child.on("close", (code) => finish(code === 0, timedOut ? "took too long" : tail));
  });
}
