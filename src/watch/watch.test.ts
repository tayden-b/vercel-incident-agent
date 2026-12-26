import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { Clock, FakeChecks, fakeDeployment, FakeInvestigator, FakeMessenger, fakeProject } from "../fakes.ts";
import { tick } from "../loop.ts";
import { Store } from "../store.ts";
import type { Deployment, LogLine, PageCheck, Vercel } from "../types.ts";
import type { VercelReader } from "./vercel.ts";
import { createWatch, PAGE_RETRY_DELAY_MS } from "./watch.ts";

const folders: string[] = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

function makeStubs(clock = new Clock()) {
  let deploymentsList: Deployment[] = [
    fakeDeployment("dpl_live", clock.ago(10), { live: true }),
    fakeDeployment("dpl_prev", clock.ago(120)),
  ];
  let buildLogsList: LogLine[] = [];
  let errorLogsList: LogLine[] = [];
  let failOn: "deployments" | "buildLogs" | "errorLogs" | "pages" | undefined;
  const sleeps: number[] = [];
  const pageResponses = new Map<string, { ok: boolean; status: number; detail: string }[]>();
  const pageCalls: string[] = [];

  const vercel: VercelReader = {
    async deployments() {
      if (failOn === "deployments") throw new Error("vercel list unavailable");
      return structuredClone(deploymentsList);
    },
    async buildLogs() {
      if (failOn === "buildLogs") throw new Error("vercel inspect unavailable");
      return structuredClone(buildLogsList);
    },
    async errorLogs() {
      if (failOn === "errorLogs") throw new Error("vercel logs unavailable");
      return structuredClone(errorLogsList);
    },
  };

  const pages: PageCheck = {
    async load(url) {
      pageCalls.push(url);
      if (failOn === "pages") throw new Error("page check crashed");
      const queue = pageResponses.get(url);
      if (queue && queue.length > 0) {
        return queue.length > 1 ? queue.shift()! : queue[0]!;
      }
      return { ok: true, status: 200, detail: "HTTP 200 OK" };
    },
  };

  const watch = createWatch({
    vercel,
    pages,
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.pass(ms / 60_000);
    },
  });

  return {
    clock,
    watch,
    vercel,
    pages,
    sleeps,
    pageCalls,
    pageResponses,
    setDeployments: (list: Deployment[]) => {
      deploymentsList = list;
    },
    goBackTo: async (id: string) => {
      deploymentsList = deploymentsList.map((d) => ({ ...d, live: d.id === id }));
      return deploymentsList.find((d) => d.live)!;
    },
    setBuildLogs: (logs: LogLine[]) => {
      buildLogsList = logs;
    },
    setErrorLogs: (logs: LogLine[]) => {
      errorLogsList = logs;
    },
    setFailOn: (target: typeof failOn) => {
      failOn = target;
    },
  };
}

describe("createWatch", () => {
  test("returns an empty list with no sleep when everything is healthy", async () => {
    const stubs = makeStubs();
    const signals = await stubs.watch(fakeProject, new Date(stubs.clock.ago(2)));

    assert.deepEqual(signals, []);
    assert.deepEqual(stubs.sleeps, []);
  });

  test("reports failed latest production deployment with build logs and ignores preview failures", async () => {
    const stubs = makeStubs();
    stubs.setDeployments([
      fakeDeployment("dpl_preview_bad", stubs.clock.ago(1), { target: "preview", state: "failed" }),
      fakeDeployment("dpl_prod_bad", stubs.clock.ago(3), { target: "production", state: "failed" }),
      fakeDeployment("dpl_prod_ok", stubs.clock.ago(60), { target: "production", state: "ready" }),
    ]);
    stubs.setBuildLogs([
      {
        at: stubs.clock.ago(3),
        level: "error",
        message: "Type error: Property 'priceCents' does not exist on type 'Product'.",
        deploymentId: "dpl_prod_bad",
      },
      {
        at: stubs.clock.ago(3),
        level: "error",
        message: 'Error: Command "npm run build" exited with 1',
        deploymentId: "dpl_prod_bad",
      },
    ]);

    const signals = await stubs.watch(fakeProject, new Date(stubs.clock.ago(5)));
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.kind, "deploy_failed");
    assert.equal(signals[0]!.deploymentId, "dpl_prod_bad");
    assert.equal(signals[0]!.logs.length, 2);
    assert.match(signals[0]!.summary, /Type error: Property 'priceCents'/);
  });

  test("ignores an older failed production deployment once a newer one is ready", async () => {
    const stubs = makeStubs();
    stubs.setDeployments([
      fakeDeployment("dpl_prod_new", stubs.clock.ago(1), { target: "production", state: "ready" }),
      fakeDeployment("dpl_prod_old_fail", stubs.clock.ago(10), { target: "production", state: "failed" }),
    ]);

    const signals = await stubs.watch(fakeProject, new Date(stubs.clock.ago(15)));
    assert.deepEqual(signals, []);
  });

  test("groups repeated error logs under one key and separates distinct problems", async () => {
    const stubs = makeStubs();
    stubs.setErrorLogs([
      {
        at: stubs.clock.ago(2),
        level: "error",
        message: "Search is slow: took 142ms (limit 100ms)",
        path: "/api/search?q=mug",
        status: 200,
        deploymentId: "dpl_live",
      },
      {
        at: stubs.clock.ago(1),
        level: "error",
        message: "Search is slow: took 390ms (limit 100ms)",
        path: "/api/search?q=lamp",
        status: 200,
        deploymentId: "dpl_live",
      },
      {
        at: stubs.clock.ago(1),
        level: "error",
        message: "Checkout failed: Missing setting PAYMENTS_URL",
        path: "/api/checkout",
        status: 500,
        deploymentId: "dpl_live",
      },
    ]);

    const signals = await stubs.watch(fakeProject, new Date(stubs.clock.ago(5)));
    assert.equal(signals.length, 2);
    assert.equal(signals[0]!.kind, "errors");
    assert.equal(signals[0]!.logs.length, 2);
    assert.equal(signals[0]!.deploymentId, "dpl_live");
    assert.match(signals[0]!.summary, /2 errors on \/api\/search/);
    assert.equal(signals[1]!.kind, "errors");
    assert.equal(signals[1]!.logs.length, 1);
    assert.notEqual(signals[0]!.key, signals[1]!.key);
  });

  test("a page must fail twice, a minute apart, and multiple failing pages share one wait", async () => {
    const stubs = makeStubs();
    const project = { ...fakeProject, pages: ["/", "/api/health", "/products/1"] };

    // `/` fails twice (counts); `/api/health` fails once then recovers (blip); `/products/1` fails twice (counts).
    stubs.pageResponses.set("https://shop.example/", [
      { ok: false, status: 500, detail: "HTTP 500 Internal Server Error" },
      { ok: false, status: 500, detail: "HTTP 500 Internal Server Error" },
    ]);
    stubs.pageResponses.set("https://shop.example/api/health", [
      { ok: false, status: 503, detail: "HTTP 503 Service Unavailable" },
      { ok: true, status: 200, detail: "HTTP 200 OK" },
    ]);
    stubs.pageResponses.set("https://shop.example/products/1", [
      { ok: false, status: 0, detail: "timed out after 10s" },
      { ok: false, status: 0, detail: "timed out after 10s" },
    ]);

    const signals = await stubs.watch(project, new Date(stubs.clock.ago(2)));

    // One 60-second wait for all three initially failing pages.
    assert.deepEqual(stubs.sleeps, [PAGE_RETRY_DELAY_MS]);
    assert.equal(signals.length, 2);
    assert.deepEqual(
      signals.map((s) => ({ kind: s.kind, key: s.key, deploymentId: s.deploymentId })),
      [
        { kind: "page_down", key: "page_down:/", deploymentId: "dpl_live" },
        { kind: "page_down", key: "page_down:/products/<id>", deploymentId: "dpl_live" },
      ],
    );
    assert.match(signals[0]!.summary, /^\/ isn't loading \(HTTP 500/);
    assert.deepEqual(signals[0]!.logs, []);
  });

  test("throws on any partial failure so silence is never mistaken for health", async () => {
    for (const target of ["deployments", "errorLogs", "pages"] as const) {
      const stubs = makeStubs();
      stubs.setFailOn(target);
      await assert.rejects(() => stubs.watch(fakeProject, new Date(stubs.clock.ago(2))));
    }

    // buildLogs failing when latest prod deploy failed must also throw.
    const stubs = makeStubs();
    stubs.setDeployments([fakeDeployment("dpl_bad", stubs.clock.ago(2), { state: "failed" })]);
    stubs.setFailOn("buildLogs");
    await assert.rejects(() => stubs.watch(fakeProject, new Date(stubs.clock.ago(5))));
  });

  test("works with src/loop.ts: attributes broken page after ship to the shipped deployment", async () => {
    const stubs = makeStubs();
    const folder = mkdtempSync(join(tmpdir(), "watch-loop-test-"));
    folders.push(folder);
    const store = new Store(folder);
    let shippedCount = 0;

    const vercel: Vercel = {
      ...stubs.vercel,
      async preview(_p, _branch) {
        return fakeDeployment("dpl_preview", stubs.clock.now().toISOString(), { target: "preview" });
      },
      async ship() {
        const shipped = fakeDeployment(`dpl_ship_${++shippedCount}`, stubs.clock.now().toISOString(), { live: true });
        stubs.setDeployments([shipped, ...(await stubs.vercel.deployments(fakeProject)).map((d) => ({ ...d, live: false }))]);
        return shipped;
      },
      rollBack: (_p, to) => stubs.goBackTo(to),
    };

    // Start with an error on dpl_live -> opens incident, rolls back, offers fix.
    stubs.setErrorLogs([
      {
        at: stubs.clock.ago(1),
        level: "error",
        message: "Checkout failed: Missing setting PAYMENTS_URL",
        path: "/api/checkout",
        status: 500,
        deploymentId: "dpl_live",
      },
    ]);
    const deps = {
      projects: [fakeProject],
      store,
      vercel,
      investigator: new FakeInvestigator(),
      messenger: new FakeMessenger(),
      pages: stubs.pages,
      watch: stubs.watch,
      runChecks: new FakeChecks().run,
      now: stubs.clock.now,
    };

    await tick(deps);
    const incident = store.list()[0]!;
    assert.equal(incident.state, "waiting_for_approval");

    // Approve and ship.
    store.decide(incident.id, "approve");
    stubs.setErrorLogs([]);
    await tick(deps);
    assert.equal(store.get(incident.id)!.state, "watching");

    // While watching, if Vercel logs fail transiently, loop does NOT resolve the incident.
    stubs.clock.pass(15);
    stubs.setFailOn("errorLogs");
    await tick(deps);
    assert.equal(store.get(incident.id)!.state, "watching");

    // Once checks succeed with no signals, loop marks it resolved.
    stubs.setFailOn(undefined);
    await tick(deps);
    assert.equal(store.get(incident.id)!.state, "resolved");
  });

  test("works with src/loop.ts: rolls back a shipped fix when a page stays down", async () => {
    const stubs = makeStubs();
    const folder = mkdtempSync(join(tmpdir(), "watch-loop-rollback-"));
    folders.push(folder);
    const store = new Store(folder);
    const rollbacks: string[] = [];

    const vercel: Vercel = {
      ...stubs.vercel,
      async preview() {
        return fakeDeployment("dpl_preview", stubs.clock.now().toISOString(), { target: "preview" });
      },
      async ship() {
        const shipped = fakeDeployment("dpl_ship_broken", stubs.clock.now().toISOString(), { live: true });
        stubs.setDeployments([shipped, ...(await stubs.vercel.deployments(fakeProject)).map((d) => ({ ...d, live: false }))]);
        return shipped;
      },
      rollBack(_p, to) {
        rollbacks.push(to);
        return stubs.goBackTo(to);
      },
    };

    // Start with an error on dpl_live -> rolls back, offers fix.
    stubs.setErrorLogs([
      {
        at: stubs.clock.ago(1),
        level: "error",
        message: "Checkout failed: Missing setting PAYMENTS_URL",
        path: "/api/checkout",
        status: 500,
        deploymentId: "dpl_live",
      },
    ]);
    const deps = {
      projects: [fakeProject],
      store,
      vercel,
      investigator: new FakeInvestigator(),
      messenger: new FakeMessenger(),
      pages: stubs.pages,
      watch: stubs.watch,
      runChecks: new FakeChecks().run,
      now: stubs.clock.now,
    };

    await tick(deps);
    const incident = store.list()[0]!;
    store.decide(incident.id, "approve");
    stubs.setErrorLogs([]);
    await tick(deps);
    assert.equal(store.get(incident.id)!.state, "watching");

    // After shipping, /api/health fails twice a minute apart -> attributed to dpl_ship_broken -> rolled back.
    stubs.pageResponses.set("https://shop.example/api/health", [
      { ok: false, status: 500, detail: "HTTP 500 Internal Server Error" },
      { ok: false, status: 500, detail: "HTTP 500 Internal Server Error" },
    ]);
    stubs.clock.pass(2);
    await tick(deps);

    // Both times to the good version, never to the bad release in between.
    assert.deepEqual(rollbacks, ["dpl_prev", "dpl_prev"]);
    assert.equal(store.get(incident.id)!.attempts, 2);
  });
});
