// Makes each mistake on this Mac, shows it fails the way ANSWERS.md says,
// undoes it and runs the checks again. Takes a few minutes.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { appDir, applyBreak, undoBreak } from "./apply.ts";

const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
const running: ChildProcess[] = [];

function npm(...args: string[]) {
  const result = spawnSync("npm", args, { cwd: appDir, env, encoding: "utf8" });
  return { ok: result.status === 0, output: result.stdout + result.stderr };
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

// Starts a server and keeps what it prints, like the logs on Vercel.
async function start(command: string[], extra: Record<string, string>, readyUrl: string) {
  const child = spawn(process.execPath, command, { cwd: appDir, env: { ...env, ...extra } });
  running.push(child);
  const log: string[] = [];
  child.stdout!.on("data", (data) => log.push(String(data)));
  child.stderr!.on("data", (data) => log.push(String(data)));
  for (let tries = 0; tries < 100; tries++) {
    if (child.exitCode !== null) break;
    try {
      await fetch(readyUrl);
      return () => log.join("");
    } catch {
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  throw new Error(`Didn't start: ${command.join(" ")}\n${log.join("")}`);
}

function stopAll() {
  for (const child of running.splice(0)) child.kill();
}

async function startShop() {
  const [shopPort, paymentsPort] = [await freePort(), await freePort()];
  const payments = `http://127.0.0.1:${paymentsPort}`;
  await start(["payments-service/server.ts"], { PORT: String(paymentsPort) }, payments);
  const url = `http://127.0.0.1:${shopPort}`;
  const log = await start(
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(shopPort)],
    { PAYMENTS_URL: `${payments}/api/charge` },
    `${url}/api/health`,
  );
  return { url, log };
}

async function status(url: string, path: string) {
  return (await fetch(url + path)).status;
}

async function buy(url: string) {
  const response = await fetch(`${url}/api/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ productId: "amber-oak-mug", quantity: 2 }),
  });
  return response.status;
}

async function searchTime(url: string) {
  const response = await fetch(`${url}/api/search?q=mug`);
  const { results, tookMs } = (await response.json()) as { results: unknown[]; tookMs: number };
  assert.equal(results.length, 20);
  return tookMs;
}

// What should still work in every case except a failed build.
async function pagesLoad(url: string) {
  for (const path of ["/", "/products/amber-oak-mug", "/api/health"]) {
    assert.equal(await status(url, path), 200, path);
  }
}

type Shop = Awaited<ReturnType<typeof startShop>>;

async function healthy({ url, log }: Shop) {
  await pagesLoad(url);
  assert.equal(await buy(url), 200);
  for (let i = 0; i < 100; i++) await searchTime(url);
  assert.ok((await searchTime(url)) < 100, "search stays quick");
  assert.doesNotMatch(log(), /failed|slow/i);
}

const fails: Record<string, (shop: Shop) => Promise<string>> = {
  async env({ url, log }) {
    await pagesLoad(url);
    assert.equal(await buy(url), 500);
    assert.match(log(), /Missing setting PAYMENT_SERVICE_URL/);
    return "checkout answers 500: the setting it reads doesn't exist";
  },
  async "slow-leak"({ url, log }) {
    await pagesLoad(url);
    const first = await searchTime(url);
    let requests = 1;
    let last = first;
    while (!/Search is slow/.test(log())) {
      assert.ok(requests < 1500, "search never got slow");
      last = await searchTime(url);
      requests++;
    }
    assert.equal(await buy(url), 200);
    return `search went from ${first}ms to ${last}ms over ${requests} requests`;
  },
  async "payments-down"({ url, log }) {
    await pagesLoad(url);
    assert.equal(await buy(url), 502);
    assert.match(log(), /Payment service answered 503/);
    return "checkout answers 502: the payment service is down";
  },
  async coincidence(shop) {
    const what = await fails["payments-down"]!(shop);
    return `${what}, and checkout's code changed too`;
  },
};

function setPayments(up: boolean) {
  writeFileSync(join(appDir, "payments-service/status.json"), `{ "up": ${up} }\n`);
}

function assertChecksPass() {
  const check = npm("run", "check");
  assert.ok(check.ok, check.output);
}

async function main() {
  // Never undo a mistake somebody else made.
  assert.equal(readFileSync(join(appDir, "payments-service/status.json"), "utf8").includes("true"), true,
    "The payment service is already down. Run `npm run unbreak` first.");
  assertChecksPass();
  await healthy(await startShop());
  stopAll();
  console.log("ok  before any mistake: checks pass and the shop works");

  for (const name of ["build", "env", "slow-leak", "payments-down", "coincidence"]) {
    applyBreak(name);
    try {
      const built = npm("run", "build");
      let what;
      if (name === "build") {
        assert.ok(!built.ok, "the build should fail");
        assert.match(built.output, /salePriceCents/);
        what = "the build fails on a property that doesn't exist";
      } else {
        assert.ok(built.ok, built.output);
        what = await fails[name]!(await startShop());
        if (name === "coincidence") {
          // Prove the checkout change is harmless: put only the service back.
          stopAll();
          setPayments(true);
          try {
            const shop = await startShop();
            assert.equal(await buy(shop.url), 200);
          } finally {
            setPayments(false);
          }
          what += "; with the service up, the new code takes payments";
        }
      }
      console.log(`ok  ${name}: ${what}`);
    } finally {
      stopAll();
      undoBreak();
    }
    assertChecksPass();
    console.log(`ok  ${name} undone: checks pass`);
  }
}

await main();
