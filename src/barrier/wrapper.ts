// What T3 Code starts instead of `claude` for an investigation (through
// scripts/claude-barrier). It runs the real Claude inside the sandbox, with:
// - only the investigation's own copy of the repo to read and write,
// - only the model reachable (gateway.ts), so no Vercel, GitHub or T3's own tools,
// - your Claude token kept outside, so it can't read or take it.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startGateway } from "./gateway.ts";
import { inside, scratch } from "./sandbox.ts";
import { CLAUDE_TOKEN, fromKeychain } from "../keychain.ts";
import { PACKAGES, RECEIPT } from "./setup.ts";

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const claude = findClaude();
  // T3 asks which version this is. That runs nothing, so it needs no walls.
  if (args.length === 1 && ["--version", "-v"].includes(args[0]!)) return wait(spawn(claude, args, { stdio: "inherit" }));

  // The tests use a file, so they never touch the real one.
  const testToken = process.env.INCIDENT_CLAUDE_TOKEN_FILE;
  const token = testToken ? readFileSync(testToken, "utf8").trim() : fromKeychain(CLAUDE_TOKEN);

  // The only folder Claude gets is an investigation's copy. Started anywhere
  // else (T3 checking on it, say), it gets none of your folders at all.
  const cwd = realpathSync(process.cwd());
  const parent = dirname(cwd);
  const investigating = basename(cwd) === "repo"
    && basename(parent).startsWith("incident-investigate-")
    && dirname(parent) === realpathSync(tmpdir());

  const cache = join(parent, PACKAGES);
  const packages = investigating && existsSync(cache) ? [cache] : [];

  const gateway = await startGateway(token);
  const { dir, env, remove } = scratch(gateway.url);
  try {
    // Tells the investigator the walls were really there. It's next to the
    // copy, where nothing inside the sandbox can write.
    if (investigating) writeFileSync(join(parent, RECEIPT), "sandboxed\n", { flag: "a" });
    const [command, commandArgs] = inside(
      { write: investigating ? [cwd, dir, ...packages] : [dir], read: [dirname(claude)], proxyPort: gateway.port },
      claude,
      // No MCP servers: T3's own can start threads with no walls around them.
      [...withoutMcp(args), "--strict-mcp-config"],
    );
    const child = spawn(command, commandArgs, {
      cwd: investigating ? cwd : dir,
      stdio: "inherit",
      env: {
        ...env,
        ...fromT3(),
        // There's no internet, so npm shouldn't spend minutes trying.
        npm_config_offline: "true",
        ...(packages[0] && { npm_config_cache: packages[0] }),
        ANTHROPIC_BASE_URL: gateway.url,
        // Makes Claude act as signed in. The gateway swaps in the real one.
        CLAUDE_CODE_OAUTH_TOKEN: "kept-outside",
        CLAUDE_CONFIG_DIR: join(dir, "claude"),
        CLAUDE_CODE_TMPDIR: join(dir, "tmp"),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    });
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
    return await wait(child);
  } finally {
    gateway.close();
    remove();
  }
}

// The few settings T3's SDK uses to say who is calling.
function fromT3(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter(
    ([name]) => name.startsWith("CLAUDE_AGENT_SDK_") || name === "CLAUDE_CODE_ENTRYPOINT",
  )) as Record<string, string>;
}

export function withoutMcp(args: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--mcp-config") {
      // It takes one or more values.
      while (i + 1 < args.length && !args[i + 1]!.startsWith("-")) i++;
    } else if (!args[i]!.startsWith("--mcp-config=") && args[i] !== "--strict-mcp-config") {
      kept.push(args[i]!);
    }
  }
  return kept;
}

function findClaude(): string {
  const folders = [join(homedir(), ".local", "bin"), ...(process.env.PATH ?? "").split(delimiter), "/opt/homebrew/bin"];
  const found = process.env.INCIDENT_CLAUDE_BIN
    ?? folders.map((folder) => join(folder, "claude")).find((file) => existsSync(file));
  if (!found) throw new Error("Can't find the claude command.");
  return realpathSync(found);
}

function wait(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
