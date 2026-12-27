// Runs a copy of the practice shop on this Mac, standing in for Vercel's servers.
// Nothing is deployed anywhere.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { git } from "./repo.ts";

export type ShopLine = { at: string; message: string; path?: string };

// One running version of the shop.
export type Server = {
  url: string;
  visit(path: string, init?: RequestInit): Promise<{ status: number; ms: number }>; // ms: as we timed it
  errors(): ShopLine[];
};

export type Shop = {
  // Builds and starts one commit. A build that fails gives back what it printed.
  deploy(ref: string): Promise<{ server: Server } | { buildLog: string[] }>;
  close(): void;
};

export type MakeShop = (repo: string, paymentsUp: boolean) => Promise<Shop>;

const payments = resolve(import.meta.dirname, "../../practice-app/payments-service");
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };

export const localShop: MakeShop = async (repo, paymentsUp) => {
  const folder = mkdtempSync(join(tmpdir(), "incident-shop-"));
  const running: ChildProcess[] = [];
  let deployed = 0;
  const close = () => {
    for (const child of running) child.kill();
    for (let i = 1; i <= deployed; i++) {
      try {
        git(repo, ["worktree", "remove", "--force", join(folder, `v${i}`)]);
      } catch {
        // It was never added.
      }
    }
    rmSync(folder, { recursive: true, force: true });
  };

  try {
    // The payment company gets its own copy, so a run never edits this repo.
    for (const file of ["server.ts", "charge.js", "package.json"]) cpSync(join(payments, file), join(folder, "payments", file));
    writeFileSync(join(folder, "payments/status.json"), `{ "up": ${paymentsUp} }\n`);
    const paymentsPort = await freePort();
    const paymentsAddress = `http://127.0.0.1:${paymentsPort}`;
    running.push(await start([join(folder, "payments/server.ts")], folder, { PORT: String(paymentsPort) }, paymentsAddress));

    return {
      close,
      async deploy(ref) {
        const dir = join(folder, `v${++deployed}`);
        git(repo, ["worktree", "add", "--quiet", "--detach", dir, ref]);
        const install = await npm(dir, ["ci", "--no-audit", "--no-fund"]);
        if (!install.ok) throw new Error(`npm ci failed: ${install.output.slice(-500)}`);
        const build = await npm(dir, ["run", "build"]);
        if (!build.ok) return { buildLog: build.output.split("\n").filter((line) => line.trim()) };

        const port = await freePort();
        const url = `http://127.0.0.1:${port}`;
        const errors: ShopLine[] = [];
        let path: string | undefined; // the request being answered, as Vercel's logs would say
        const child = await start(
          ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)],
          dir, { PAYMENTS_URL: `${paymentsAddress}/api/charge` }, `${url}/api/health`,
          (text) => {
            for (const message of text.split("\n").filter((line) => line.trim())) {
              errors.push({ at: new Date().toISOString(), message, path });
            }
          },
        );
        running.push(child);
        return {
          server: {
            url,
            errors: () => [...errors],
            async visit(to, init) {
              path = to.split("?")[0];
              const startedAt = performance.now();
              const response = await fetch(url + to, { ...init, signal: AbortSignal.timeout(30_000) });
              await response.arrayBuffer();
              const ms = performance.now() - startedAt;
              await delay(5); // let what it logged arrive while we know which request it was
              return { status: response.status, ms };
            },
          },
        };
      },
    };
  } catch (error) {
    close();
    throw error;
  }
};

function npm(cwd: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((done, fail) => {
    const child = spawn("npm", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60_000 });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    child.on("error", fail);
    child.on("close", (code) => done({ ok: code === 0, output }));
  });
}

async function start(
  args: string[], cwd: string, extra: Record<string, string>, readyUrl: string, onError?: (text: string) => void,
): Promise<ChildProcess> {
  const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  let partLine = "";
  child.stdout!.on("data", (data) => { said += data; });
  child.stderr!.on("data", (data) => {
    said += data;
    const lines = (partLine + data).split("\n");
    partLine = lines.pop()!;
    onError?.(lines.join("\n"));
  });
  for (let tries = 0; tries < 200 && child.exitCode === null; tries++) {
    try {
      await fetch(readyUrl);
      return child;
    } catch {
      await delay(100);
    }
  }
  child.kill();
  throw new Error(`Didn't start: ${args.join(" ")}\n${said.slice(-500)}`);
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}
