import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  Clock, FakeChecks, fakeDeployment, FakeInvestigator, FakeMessenger, FakePageCheck, fakeProject,
  FakeVercel, FakeWatch, fixedDiagnosis,
} from "./fakes.ts";
import { tick, type Deps } from "./loop.ts";
import { mayRollBack, mayShip } from "./rules.ts";
import { Store, type StoredIncident } from "./store.ts";
import type { Signal } from "./types.ts";

const folders: string[] = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

// Stops the process partway: from the chosen save on, nothing more is written.
class Crashed extends Error {}
class CrashingStore extends Store {
  saves = 0;
  crashAt = Infinity;
  keepThatSave = true;
  intents: number[] = []; // saves that say "about to start something"
  override save(incident: StoredIncident): void {
    this.saves += 1;
    const { rollback, ship, undo } = incident.progress;
    const investigating = incident.timeline.at(-1)?.text.startsWith("Investigating,");
    if (investigating || [rollback, ship, undo].includes("started")) this.intents.push(this.saves);
    if (this.saves === this.crashAt && this.keepThatSave) super.save(incident);
    if (this.saves >= this.crashAt) throw new Crashed("stopped");
    super.save(incident);
  }
}

// A shop with an old healthy release and a new one.
function world(newReleaseAge = 5) {
  const clock = new Clock();
  const vercel = new FakeVercel(clock);
  vercel.list = [fakeDeployment("new", clock.ago(newReleaseAge), { live: true }), fakeDeployment("old", clock.ago(600))];
  const folder = mkdtempSync(join(tmpdir(), "incident-test-"));
  folders.push(folder);
  const fakes = {
    clock, vercel, folder,
    store: new CrashingStore(folder),
    investigator: new FakeInvestigator(),
    messenger: new FakeMessenger(),
    pages: new FakePageCheck(),
    watch: new FakeWatch(),
    checks: new FakeChecks(),
  };
  const deps = (): Deps => ({
    projects: [fakeProject],
    store: w.store, // read each round, so a restart can swap it
    vercel, investigator: fakes.investigator, messenger: fakes.messenger, pages: fakes.pages,
    watch: fakes.watch.watch, runChecks: fakes.checks.run, now: clock.now,
  });
  const signal = (extra: Partial<Signal> = {}): Signal => ({
    project: "shop", kind: "errors", key: "checkout-500", summary: "Checkout is failing",
    deploymentId: "new", seenAt: clock.now().toISOString(), logs: [], ...extra,
  });
  const w = {
    ...fakes,
    signal,
    run: () => tick(deps()),
    only() {
      const all = w.store.list();
      assert.equal(all.length, 1);
      return all[0]!;
    },
  };
  return w;
}
type World = ReturnType<typeof world>;

// Break it, run until a fix is offered, approve, and let the watching finish.
async function approveAndShip(w: World) {
  w.watch.signals = [w.signal()];
  await w.run();
  w.store.decide(w.only().id, "approve");
  w.watch.signals = [];
  await w.run();
}

test("a bad release is rolled back, fixed, approved, shipped and watched", async () => {
  const w = world();
  w.watch.signals = [w.signal()];
  await w.run();

  let incident = w.only();
  assert.equal(incident.state, "waiting_for_approval");
  assert.equal(incident.rolledBackTo, "old");
  assert.equal(incident.previewUrl, "https://preview-1.example");
  assert.deepEqual(w.pages.loaded, ["https://preview-1.example/", "https://preview-1.example/api/health"]);
  assert.deepEqual(w.vercel.calls, ["rollBack old", "preview fix/setting"]);
  assert.match(w.messenger.sent[0]!, /rolled back.*won't go live/);
  assert.match(w.messenger.sent[1]!, /fix ready.*npm run approve/);

  w.store.decide(incident.id, "approve");
  w.watch.signals = [];
  await w.run();
  assert.equal(w.only().state, "watching");

  w.clock.pass(9);
  await w.run();
  assert.equal(w.only().state, "watching");

  w.clock.pass(2);
  await w.run();
  incident = w.only();
  assert.equal(incident.state, "resolved");
  assert.equal(w.vercel.calls.at(-1), "ship fix/setting");
  assert.match(w.messenger.sent.at(-1)!, /hasn't come back/);
});

test("the rules still say yes at the moment production is changed", async () => {
  const w = world();
  const answers: boolean[] = [];
  const rollBack = w.vercel.rollBack.bind(w.vercel);
  w.vercel.rollBack = async (p, to) => {
    answers.push(mayRollBack("shop", w.vercel.list, w.store.list(), w.clock.now()).ok);
    return rollBack(p, to);
  };
  const ship = w.vercel.ship.bind(w.vercel);
  w.vercel.ship = async (p, branch) => {
    answers.push(mayShip(w.only(), branch).ok);
    return ship(p, branch);
  };
  await approveAndShip(w);
  w.watch.signals = [w.signal()]; // the fix fails, so it's rolled back again
  await w.run();
  assert.deepEqual(answers, [true, true, true]);
});

test("a failed build is fixed without rolling anything back", async () => {
  const w = world();
  w.vercel.list[0]!.state = "failed";
  w.vercel.makeLive("old");
  w.watch.signals = [w.signal({ kind: "deploy_failed", key: "build", summary: "The build failed" })];
  await w.run();

  assert.equal(w.only().state, "waiting_for_approval");
  assert.equal(w.only().rolledBackTo, undefined);
  assert.deepEqual(w.vercel.calls, ["preview fix/setting"]);
});

test("an old release, or errors that started before it, aren't rolled back", async () => {
  for (const w of [world(600), world(5)]) {
    const before = w.clock.ago(30);
    w.watch.signals = [w.signal({ logs: [{ at: before, level: "error", message: "timeout", deploymentId: "new" }] })];
    await w.run();
    assert.ok(!w.vercel.calls.includes("rollBack"));
  }
});

test("a fix that doesn't work goes back to what was live before it, not to the bad release", async () => {
  const w = world();
  await approveAndShip(w);
  w.watch.signals = [w.signal({ deploymentId: w.only().progress.shipped })];
  await w.run();
  assert.deepEqual(w.vercel.calls.filter((c) => c.startsWith("rollBack")), ["rollBack old", "rollBack old"]);
  assert.equal(w.vercel.list.find((d) => d.live)!.id, "old");
});

test("a newer build that isn't live isn't blamed or rolled back", async () => {
  const w = world();
  w.vercel.makeLive("old");
  w.watch.signals = [w.signal({ kind: "page_down", deploymentId: undefined })];
  await w.run();
  assert.deepEqual(w.vercel.calls, ["preview fix/setting"]);
});

test("a repeat of an open problem joins it", async () => {
  const w = world();
  const line = (message: string) => ({ at: w.clock.now().toISOString(), level: "error" as const, message, deploymentId: "new" });
  w.watch.signals = [w.signal({ logs: [line("first")] })];
  await w.run();
  w.clock.pass(2);
  w.watch.signals = [w.signal({ logs: [line("second")] })];
  await w.run();
  // The same bad release showing up another way, soon after.
  w.watch.signals = [w.signal({ kind: "page_down", key: "home" })];
  await w.run();

  assert.equal(w.only().signal.logs.length, 2);
  assert.equal(w.investigator.calls, 1);
  assert.equal(w.messenger.sent.length, 2);
  assert.equal(w.vercel.calls.filter((c) => c.startsWith("rollBack")).length, 1);
});

test("a rejected fix is never shipped, and the problem doesn't reopen until it has been quiet", async () => {
  const w = world();
  w.watch.signals = [w.signal()];
  await w.run();
  w.store.decide(w.only().id, "reject");
  await w.run();
  assert.equal(w.only().state, "rejected");
  assert.throws(() => w.store.decide(w.only().id, "approve"), /isn't waiting/);

  w.clock.pass(2);
  w.watch.signals = [w.signal()];
  await w.run();
  assert.equal(w.only().state, "rejected");
  assert.ok(!w.vercel.calls.some((c) => c.startsWith("ship")));

  w.clock.pass(45);
  w.watch.signals = [w.signal()];
  await w.run();
  assert.equal(w.store.list().length, 2);
});

test("after a rollback, a new release that breaks the same way is a new incident", async () => {
  const w = world();
  w.watch.signals = [w.signal()];
  await w.run();
  w.store.decide(w.only().id, "reject");
  await w.run();
  const { rolledBackTo, signal } = w.only();
  assert.ok(rolledBackTo && signal.deploymentId);

  // Late lines from the bad release, or trouble on the restored one, are the same problem.
  for (const deploymentId of [signal.deploymentId, rolledBackTo, undefined]) {
    w.clock.pass(2);
    w.watch.signals = [{ ...w.signal(), deploymentId }];
    await w.run();
    assert.equal(w.only().state, "rejected");
  }

  w.clock.pass(2);
  w.watch.signals = [{ ...w.signal(), deploymentId: "dpl_newer" }];
  await w.run();
  assert.equal(w.store.list().length, 2);
});

describe("a fix that doesn't work", () => {
  for (const [name, breakIt] of [
    ["fails the checks", (w: World) => { w.checks.results = [false]; }],
    ["gives a preview that won't build", (w: World) => { w.vercel.previewState = "failed"; }],
    ["gives a preview with a broken page", (w: World) => { w.pages.broken = ["health"]; }],
    ["names the main branch", (w: World) => { w.investigator.answers = [{ ...fixedDiagnosis, branch: "main" }]; }],
  ] as const) {
    test(`${name}: two tries, then the person`, async () => {
      const w = world();
      breakIt(w);
      w.watch.signals = [w.signal()];
      await w.run();

      assert.equal(w.only().state, "needs_person");
      assert.equal(w.only().attempts, 2);
      assert.equal(w.investigator.calls, 2);
      assert.match(w.messenger.sent.at(-1)!, /didn't work/);
      assert.ok(!w.vercel.calls.some((c) => c.startsWith("ship")));
    });
  }

  test("still broken after shipping: rolled back, one more try, then the person", async () => {
    const w = world();
    await approveAndShip(w);

    w.watch.signals = [w.signal({ deploymentId: "production-2" })];
    await w.run();
    assert.equal(w.only().state, "waiting_for_approval");
    assert.equal(w.only().attempts, 2);
    assert.equal(w.vercel.calls.filter((c) => c.startsWith("rollBack")).length, 2);
    assert.ok(w.messenger.sent.some((t) => /still there.*rolled it back.*once more/.test(t)));

    w.store.decide(w.only().id, "approve");
    w.watch.signals = [];
    await w.run();
    w.watch.signals = [w.signal()];
    await w.run();
    assert.equal(w.only().state, "needs_person");
    assert.equal(w.vercel.calls.filter((c) => c.startsWith("rollBack")).length, 3);
  });

  test("an old approval doesn't ship the next fix", async () => {
    const w = world();
    await approveAndShip(w);
    w.watch.signals = [w.signal()];
    await w.run();
    w.watch.signals = [];
    await w.run();
    assert.equal(w.only().state, "waiting_for_approval");
    assert.equal(w.vercel.calls.filter((c) => c.startsWith("ship")).length, 1);
  });

  test("lines from before the fix shipped don't count against it", async () => {
    const w = world();
    const old = { at: w.clock.ago(1), level: "error" as const, message: "old", deploymentId: "new" };
    await approveAndShip(w);
    w.watch.signals = [w.signal({ logs: [old] })];
    await w.run();
    assert.equal(w.only().state, "watching");
  });

  test("nothing is called healthy while the project can't be checked", async () => {
    const w = world();
    await approveAndShip(w);
    w.clock.pass(20);
    w.watch.down = true;
    await w.run();
    assert.equal(w.only().state, "watching");
  });
});

test("something only a person can fix is explained and left alone", async () => {
  const w = world(600);
  w.investigator.answers = [{
    cause: "The payment service is down.", evidence: [], outcome: "needs_person", forPerson: "Wait for them.",
  }];
  w.watch.signals = [w.signal()];
  await w.run();
  w.clock.pass(2);
  await w.run();

  assert.equal(w.only().state, "needs_person");
  assert.deepEqual(w.vercel.calls, []);
  assert.deepEqual(w.messenger.sent, ["shop: needs you. The payment service is down. Wait for them."]);
});

test("a problem that isn't one is closed once, quietly", async () => {
  const w = world(600);
  w.investigator.answers = [{ cause: "A bot asked for a missing page.", evidence: [], outcome: "not_a_problem" }];
  w.watch.signals = [w.signal()];
  await w.run();
  w.clock.pass(2);
  await w.run();
  assert.equal(w.only().state, "resolved");
  assert.equal(w.investigator.calls, 1);
  assert.deepEqual(w.messenger.sent, []);
});

test("an investigation that keeps failing is handed over", async () => {
  const w = world();
  w.investigator.answers = [new Error("no answer")];
  w.watch.signals = [w.signal()];
  await w.run();
  assert.equal(w.only().state, "needs_person");
  assert.equal(w.investigator.calls, 2);
});

test("a restart during the page checks doesn't deploy the preview again", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = world();
  const load = w.pages.load.bind(w.pages);
  w.pages.load = async () => {
    w.store.crashAt = 0; // nothing more gets written
    throw new Crashed("stopped");
  };
  w.watch.signals = [w.signal()];
  await w.run().catch((error) => assert.ok(error instanceof Crashed));

  w.pages.load = load;
  w.store = new CrashingStore(w.folder);
  await w.run();
  assert.equal(w.only().state, "waiting_for_approval");
  assert.equal(w.only().attempts, 1);
  assert.equal(w.vercel.calls.filter((c) => c.startsWith("preview")).length, 1);
});

describe("a preview that can't be checked", () => {
  const cannot = [
    { status: 401, detail: "behind Vercel's login" },
    { status: 0, detail: "could not load page: getaddrinfo ENOTFOUND preview" },
  ];
  for (const answer of cannot) {
    test(`still offers the fix and says so: ${answer.detail}`, async () => {
      const w = world();
      w.pages.load = async () => ({ ok: false, ...answer });
      w.watch.signals = [w.signal()];
      await w.run();
      assert.equal(w.only().state, "waiting_for_approval");
      assert.equal(w.only().attempts, 1);
      assert.equal(w.investigator.calls, 1);
      assert.match(w.messenger.sent.at(-2)!, /fix ready/);
      assert.match(w.messenger.sent.at(-1)!, /preview couldn't be opened/);
    });
  }

  for (const detail of ["timed out after 10s", "could not load page: redirect count exceeded"]) {
    test(`isn't the same as a page that fails: ${detail}`, async () => {
      const w = world();
      w.pages.load = async () => ({ ok: false, status: 0, detail });
      w.watch.signals = [w.signal()];
      await w.run();
      assert.equal(w.only().state, "needs_person");
      assert.equal(w.only().attempts, 2);
    });
  }

  test("doesn't hide another page that does fail", async () => {
    const w = world();
    w.pages.load = async (url) => url.endsWith("/api/health")
      ? { ok: false, status: 500, detail: "HTTP 500" }
      : { ok: false, status: 401, detail: "behind Vercel's login" };
    w.watch.signals = [w.signal()];
    await w.run();
    assert.equal(w.only().state, "needs_person");
  });
});

test("texts that can't be sent are kept and sent later", async () => {
  const w = world();
  w.messenger.down = true;
  w.watch.signals = [w.signal()];
  await w.run();
  assert.equal(w.only().state, "waiting_for_approval");

  w.messenger.down = false;
  await w.run();
  assert.equal(w.messenger.sent.length, 2);
});

describe("a fix that takes a while to go live", () => {
  // Ship returns while production is still building.
  async function shipSlowly() {
    const w = world();
    w.vercel.shipState = "building";
    await approveAndShip(w);
    return w;
  }

  test("isn't watched until it's live, and the old version's errors don't count", async () => {
    const w = await shipSlowly();
    w.clock.pass(15);
    w.watch.signals = [w.signal()];
    await w.run();
    assert.equal(w.only().state, "watching");

    w.watch.signals = [];
    // Built, but Vercel hasn't pointed the site at it yet.
    w.vercel.list[0]!.state = "ready";
    w.clock.pass(11);
    await w.run();
    assert.equal(w.only().state, "watching");
    assert.equal(w.only().progress.shippedAt, undefined);

    w.vercel.makeLive(w.vercel.list[0]!.id);
    await w.run();
    w.clock.pass(9);
    await w.run();
    assert.equal(w.only().state, "watching");

    w.clock.pass(2);
    await w.run();
    assert.equal(w.only().state, "resolved");
    assert.equal(w.vercel.calls.filter((c) => c.startsWith("rollBack")).length, 1);
  });

  test("and then fails to build gets another try", async () => {
    const w = await shipSlowly();
    w.vercel.list[0]!.state = "failed";
    await w.run();
    assert.equal(w.only().attempts, 2);
    assert.equal(w.only().state, "waiting_for_approval");
  });

  test("and never does is handed to the person", async () => {
    const w = await shipSlowly();
    w.clock.pass(31);
    await w.run();
    assert.equal(w.only().state, "needs_person");
    assert.match(w.messenger.sent.at(-1)!, /wasn't live/);
  });
});

test("time spent on other incidents doesn't cut the watch short", async () => {
  const w = world();
  await approveAndShip(w);
  w.clock.pass(8);
  // A different problem whose investigation runs past the end of the window.
  w.investigator.investigate = async () => {
    w.clock.pass(3);
    return { cause: "Another company is down.", evidence: [], outcome: "needs_person" };
  };
  w.watch.signals = [w.signal({ key: "other", deploymentId: undefined })];
  const [fix] = w.store.list();
  // Listed first, so it runs before the watched incident is looked at.
  w.store.save({
    ...fix!, id: "earlier", openedAt: w.clock.ago(60), state: "investigating", attempts: 0,
    signal: w.signal({ key: "other", deploymentId: undefined }), progress: { rollback: "done", outbox: [] },
  });
  await w.run();
  assert.equal(w.store.get(fix!.id)!.state, "watching");

  w.watch.signals = [];
  await w.run();
  assert.equal(w.store.get(fix!.id)!.state, "resolved");
});

test("a different problem isn't swallowed by a finished incident", async () => {
  const w = world();
  w.watch.signals = [w.signal()];
  await w.run();
  w.store.decide(w.only().id, "reject");
  await w.run();
  w.watch.signals = [w.signal({ key: "search-500", summary: "Search is failing" })];
  await w.run();
  assert.equal(w.store.list().length, 2);
  assert.equal(w.investigator.calls, 2);
});

describe("a restart in the middle of an incident", () => {
  // The whole story, written so it can be picked up again from any point.
  async function story(w: World, firstFixFails: boolean) {
    let stopped = false;
    for (let round = 0; round < 12; round++) {
      const incident = w.store.list()[0];
      const stillFailing = firstFixFails && incident?.state === "watching" && incident.attempts === 1;
      w.watch.signals = !incident || incident.state === "open" || stillFailing ? [w.signal()] : [];
      if (incident?.state === "waiting_for_approval") w.store.decide(incident.id, "approve");
      if (incident?.state === "watching") w.clock.pass(11);
      try {
        await w.run();
      } catch (error) {
        if (!(error instanceof Crashed)) throw error;
      }
      if (!stopped && w.store.saves >= w.store.crashAt) {
        stopped = true;
        w.store = new CrashingStore(w.folder); // start again from disk
      }
    }
  }

  const done = (w: World) => ({
    state: w.only().state, vercel: w.vercel.calls, investigations: w.investigator.calls,
    checks: w.checks.calls, texts: w.messenger.sent.map((t) => t.replace(/shop-\d+-\w+/, "ID")),
  });

  async function uninterrupted(firstFixFails: boolean) {
    const w = world();
    await story(w, firstFixFails);
    return { expected: done(w), saves: w.store.saves, intents: w.store.intents };
  }

  const count = (calls: string[], call: string) => calls.filter((c) => c === call).length;

  for (const firstFixFails of [false, true]) {
    const which = firstFixFails ? "with a fix that fails once" : "with a fix that works";

    test(`${which}: stopped between steps, nothing is repeated or lost`, async (t) => {
      t.mock.method(console, "error", () => {});
      const { expected, saves, intents } = await uninterrupted(firstFixFails);
      assert.equal(expected.state, "resolved");
      for (let crashAt = 1; crashAt <= saves; crashAt++) {
        // Right after an intent is mid-step. The next test covers those.
        if (intents.includes(crashAt)) continue;
        const w = world();
        w.store.crashAt = crashAt;
        await story(w, firstFixFails);
        const actual = done(w);
        // Stopped between sending a text and noting it was sent: it goes twice.
        actual.texts = [...new Set(actual.texts)];
        assert.deepEqual(actual, expected, `stopped after save ${crashAt}`);
      }
    });

    test(`${which}: stopped during a step, production isn't changed twice`, async (t) => {
      t.mock.method(console, "error", () => {});
      const { expected, saves } = await uninterrupted(firstFixFails);
      for (let crashAt = 1; crashAt <= saves; crashAt++) {
        for (const keepThatSave of [true, false]) {
          const w = world();
          w.store.crashAt = crashAt;
          w.store.keepThatSave = keepThatSave;
          await story(w, firstFixFails);
          const where = `stopped at save ${crashAt}, kept: ${keepThatSave}`;
          for (const change of ["rollBack old", "ship fix/setting"]) {
            assert.ok(count(w.vercel.calls, change) <= count(expected.vercel, change), `${where}: extra ${change}`);
          }
          assert.ok(["resolved", "needs_person"].includes(w.only().state), `${where}: left ${w.only().state}`);
          assert.ok(w.messenger.sent.length > 0, `${where}: the person heard nothing`);
          assert.ok(w.investigator.calls <= 2, `${where}: too many investigations`);
        }
      }
    });
  }

  for (const failing of ["rollBack", "ship"] as const) {
    test(`a failed ${failing} isn't retried`, async () => {
      const w = world();
      w.vercel.failOn = failing;
      await approveAndShip(w);
      await w.run();
      assert.equal(w.vercel.calls.filter((c) => c.startsWith(failing)).length, 1);
      assert.ok(w.messenger.sent.some((text) => /didn't work/.test(text)));
    });
  }
});
