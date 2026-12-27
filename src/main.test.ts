import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FakeInvestigator, FakeMessenger, FakeWatch, fixedDiagnosis } from "./fakes.ts";
import { lockOneCopy, ROUND_MS, start, type Options } from "./main.ts";
import { Store } from "./store.ts";
import type { RunCommand } from "./watch/index.ts";

function setUp(t: TestContext, dryRun: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "incident-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configFile = join(dir, "incident.config.json");
  writeFileSync(configFile, JSON.stringify({
    phoneNumber: "+15555550100",
    dryRun,
    projects: [{ name: "shop", path: dir, vercelProject: "shop", url: "https://shop.example", pages: ["/"], checks: ["true"] }],
  }));
  return { configFile, dataDir: join(dir, "data"), log: () => {} };
}

// Stands in for the `vercel` command: a new release is live, an older one was fine.
function fakeCli() {
  const calls: string[][] = [];
  const made = (minutesAgo: number) => Date.now() - minutesAgo * 60_000;
  const list = [
    { uid: "dpl_new", url: "new.example", state: "READY", target: "production", created: made(5) },
    { uid: "dpl_old", url: "old.example", state: "READY", target: "production", created: made(60) },
  ];
  const run: RunCommand = async (_command, args) => {
    calls.push(args);
    const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
    if (args[0] === "api" && args[1]!.startsWith("/v7/")) return ok(JSON.stringify({ deployments: list }));
    if (args[0] === "api") return ok(JSON.stringify({ id: "dpl_new", url: "new.example", readyState: "READY", target: "production", createdAt: made(5) }));
    if (args[0] === "logs") return ok("");
    if (args[0] === "curl") return ok(`200 ${args[1]}`);
    throw new Error(`A test must not run: vercel ${args.join(" ")}`);
  };
  return { run, calls };
}

// Vercel's login page, which answers 200.
const loginPage = (async () => ({
  ok: true, status: 200, statusText: "OK", url: "https://vercel.com/login", headers: new Headers(), body: null,
})) as unknown as typeof fetch;

async function rounds(count: number, options: Options): Promise<number[]> {
  const stop = new AbortController();
  const waits: number[] = [];
  await start({
    ...options,
    stop: stop.signal,
    sleep: async (ms) => {
      waits.push(ms);
      if (waits.length >= count) stop.abort();
    },
  });
  return waits;
}

test("runs a round every two minutes", async (t) => {
  const watch = new FakeWatch();
  let looks = 0;
  const waits = await rounds(3, {
    ...setUp(t, true),
    parts: { watch: (p, since) => (looks++, watch.watch(p, since)), messenger: new FakeMessenger() },
  });
  assert.equal(looks, 3);
  assert.ok(waits.every((ms) => ms > ROUND_MS - 5_000 && ms <= ROUND_MS));
});

test("a dry run changes nothing on Vercel, and every text says it's a dry run", async (t) => {
  const { run, calls } = fakeCli();
  const messenger = new FakeMessenger();
  const investigator = new FakeInvestigator();
  investigator.answers = [{ ...fixedDiagnosis, outcome: "needs_person", forPerson: "Renew the key." }];
  const at = new Date().toISOString();
  const watch = new FakeWatch();
  watch.signals = [{
    project: "shop", kind: "errors", key: "errors:/:boom", summary: "Error on /: boom", deploymentId: "dpl_new", seenAt: at,
    logs: [{ at, level: "error", message: "boom", deploymentId: "dpl_new" }],
  }];

  await rounds(1, { ...setUp(t, true), run, parts: { watch: watch.watch, messenger, investigator } });

  assert.equal(messenger.sent.length, 2);
  assert.ok(messenger.sent.every((text) => text.startsWith("[Dry run]")), messenger.sent.join("\n"));
  assert.match(messenger.sent[0]!, /would roll back[\s\S]*Nothing changed on Vercel/);
  assert.ok(calls.every((args) => ["api", "logs"].includes(args[0]!)));
});

test("a dry run doesn't try to get past Vercel's login", async (t) => {
  const { run, calls } = fakeCli();
  // Two waits: the watch's own before it loads the page again, then the round's.
  await rounds(2, {
    ...setUp(t, true), run, fetch: loginPage,
    parts: { messenger: new FakeMessenger(), investigator: new FakeInvestigator() },
  });
  assert.equal(calls.some((args) => args[0] === "curl"), false);
});

test("a live run gets past Vercel's login", async (t) => {
  const { run, calls } = fakeCli();
  const messenger = new FakeMessenger();
  await rounds(1, { ...setUp(t, false), run, fetch: loginPage, parts: { messenger } });
  assert.equal(calls.some((args) => args[0] === "curl"), true);
  assert.deepEqual(messenger.sent, []);
});

test("a second copy refuses to start", async (t) => {
  const options = setUp(t, true);
  const unlock = lockOneCopy(options.dataDir);
  await assert.rejects(start(options), /Another copy is already running/);

  // And from a separate process, which is how it happens for real.
  const main = new URL("./main.ts", import.meta.url).href;
  const other = spawnSync(process.execPath, ["--input-type=module", "-e",
    `const { lockOneCopy } = await import(${JSON.stringify(main)}); lockOneCopy(${JSON.stringify(options.dataDir)});`,
  ], { encoding: "utf8" });
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /Another copy is already running/);

  unlock();
  lockOneCopy(options.dataDir)();
});

test("with an approval page, an answer given there ships the fix, and the text points to the page", async (t) => {
  const options = setUp(t, true);
  const settings = JSON.parse(readFileSync(options.configFile, "utf8"));
  settings.approvePage = { url: "https://approve.example" };
  writeFileSync(options.configFile, JSON.stringify(settings));

  // The page, played by a few lines: it approves whatever is waiting.
  const page = (async (url: string, init?: RequestInit) => {
    assert.match(url, /^https:\/\/approve\.example\/?$/);
    const signedIn = new Headers(init?.headers).has("x-vercel-protection-bypass");
    if (!signedIn) return new Response("", { status: 401, headers: { "set-cookie": "_vercel_sso_nonce=1" } });
    if (init?.method !== "POST") return Response.json({ productionHost: "approve.example" });
    const { incidents } = JSON.parse(init.body as string);
    const answers = incidents
      .filter((i: { state: string }) => i.state === "waiting_for_approval")
      .map((i: { id: string; attempts: number }) => (
        { id: i.id, attempt: i.attempts, answer: "approve", at: new Date().toISOString() }
      ));
    return Response.json({ answers });
  }) as unknown as typeof fetch;

  const { run } = fakeCli();
  const messenger = new FakeMessenger();
  const at = new Date().toISOString();
  const watch = new FakeWatch();
  watch.signals = [{ project: "shop", kind: "page_down", key: "k", summary: "The home page is down.", seenAt: at, logs: [] }];
  const investigator = new FakeInvestigator();
  investigator.answers = [fixedDiagnosis];
  await rounds(3, {
    ...options,
    run,
    fetch: page,
    secret: () => "s",
    parts: {
      watch: (p, since) => watch.watch(p, since), messenger, investigator,
      runChecks: async () => ({ ok: true, detail: "" }),
    },
  });

  const incident = new Store(options.dataDir).list()[0]!;
  assert.equal(incident.state, "resolved");
  assert.ok(incident.timeline.some((entry) => entry.text === "Approved."));
  assert.ok(messenger.sent.some((text) => text.includes("Approve: https://approve.example")), messenger.sent.join("\n"));
});
