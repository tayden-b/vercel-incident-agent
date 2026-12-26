// The Mac and the page talking over real HTTP, behind a stand-in for Vercel's
// login, with the real loop on fakes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createHandler } from "../../approve-page/lib/handler.ts";
import type { Storage } from "../../approve-page/lib/storage.ts";
import { Store, type StoredIncident } from "../store.ts";
import { createPhone, forThePage } from "./index.ts";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get: async (key) => values.get(key),
    set: async (key, value, options) => {
      if (!options?.onlyIfNew || !values.has(key)) values.set(key, value);
    },
  };
}

async function setUp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "phone-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vercel = { locked: true, productionHost: "locked.example" as string | undefined, seen: [] as string[] };
  let now = new Date("2026-12-26T12:00:00.000Z");
  const storage = memoryStorage();

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const signedIn = req.headers["x-vercel-protection-bypass"] === "secret" || req.headers.cookie === "signed-in";
    if (vercel.locked && !signedIn) {
      res.writeHead(401, { "set-cookie": "_vercel_sso_nonce=1" }).end("Sign in");
      return;
    }
    vercel.seen.push(req.method!);
    const handle = createHandler({ storage, productionHost: vercel.productionHost, now: () => now });
    const response = await handle(new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method!,
      headers: req.headers as Record<string, string>,
      body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
    }));
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const store = new Store(dir);
  const logs: string[] = [];
  // Made-up production addresses, each answering a stranger its own way.
  const doFetch: typeof fetch = async (input, init) => {
    switch (new URL(String(input)).hostname) {
      case "locked.example": return new Response("", { status: 401, headers: { "set-cookie": "_vercel_sso_nonce=1" } });
      case "open.example": return new Response("hello");
      case "broken.example": return new Response("oops", { status: 500 });
      case "slow.example": throw new DOMException("too slow", "TimeoutError");
      default: return fetch(input, init);
    }
  };
  const phone = createPhone({ url, bypassSecret: "secret", store, dryRun: false, log: (l) => logs.push(l), fetch: doFetch });

  const browser = {
    read: async (path = "") => (await fetch(url + path, { headers: { cookie: "signed-in" } })).text(),
    press: (fields: Record<string, string>, headers: Record<string, string> = { origin: url.slice(0, -1) }) =>
      fetch(url, {
        method: "POST", redirect: "manual",
        headers: { cookie: "signed-in", "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(fields),
      }),
  };
  return { store, phone, browser, logs, vercel, url, later: () => (now = new Date(now.getTime() + 60_000)) };
}

function waiting(overrides: Partial<StoredIncident> = {}): StoredIncident {
  return {
    id: "shop-1", project: "shop", openedAt: "2026-12-26T11:00:00.000Z", state: "waiting_for_approval", attempts: 1,
    previewUrl: "https://shop-preview.example",
    signal: {
      project: "shop", kind: "errors", key: "k", summary: "Checkout is failing", seenAt: "2026-12-26T11:00:00.000Z",
      logs: [{ at: "2026-12-26T11:00:00.000Z", level: "error", message: "SECRET LOG LINE", deploymentId: "d" }],
    },
    diagnosis: {
      cause: "A setting was <renamed>.", evidence: [{ source: "logs", detail: "missing setting" }],
      outcome: "fixed", branch: "fix/x", changes: "Reads the new name.",
    },
    timeline: [], progress: { outbox: [] },
    ...overrides,
  };
}

const approve = { id: "shop-1", attempt: "1", answer: "approve" };

test("a button on the page becomes the Mac's decision", async (t) => {
  const { store, phone, browser, logs } = await setUp(t);
  store.save(waiting());
  await phone.sync();

  const page = await browser.read();
  assert.match(page, /shop: Waiting for you/);
  assert.match(page, /value="approve">Approve/);
  assert.match(page, /A setting was &#60;renamed&#62;\./);
  assert.match(page, /href="https:\/\/shop-preview\.example"/);
  assert.doesNotMatch(page, /SECRET LOG LINE|<renamed>|Dry run/);

  assert.equal((await browser.press(approve)).status, 303);
  assert.equal(store.decision("shop-1"), undefined); // until the Mac asks
  assert.match(await browser.read(), /Approved\.<\/strong> The Mac acts on it/);

  await phone.sync();
  assert.deepEqual(store.decision("shop-1"), { answer: "approve", attempt: 1, at: "2026-12-26T12:00:00.000Z" });
  await phone.sync(); // the same answer again changes nothing
  assert.deepEqual(logs, ["Approved from the phone: shop-1"]);
});

test("the first answer stands, and a later one typed on the Mac wins", async (t) => {
  const { store, phone, browser, later } = await setUp(t);
  store.save(waiting());
  await phone.sync();
  await browser.press(approve);
  await browser.press({ ...approve, answer: "reject" });
  await phone.sync();
  assert.equal(store.decision("shop-1")?.answer, "approve");

  store.decide("shop-1", "reject", later());
  await phone.sync();
  assert.equal(store.decision("shop-1")?.answer, "reject");
});

test("an answer about an earlier fix doesn't count", async (t) => {
  const { store, phone, browser } = await setUp(t);
  store.save(waiting());
  await phone.sync();
  await browser.press(approve);
  store.save(waiting({ attempts: 2 })); // the Mac moved on to a second fix
  await phone.sync();
  assert.equal(store.decision("shop-1"), undefined);

  const stale = await browser.press(approve); // an old tab
  assert.equal(stale.headers.get("location"), "/?stale");
  assert.match(await browser.read("?stale"), /Nothing was recorded/);
  await phone.sync();
  assert.equal(store.decision("shop-1"), undefined);
});

test("another website can't press the buttons or replace the list", async (t) => {
  const { store, phone, browser, url } = await setUp(t);
  store.save(waiting());
  await phone.sync();
  for (const headers of [{}, { origin: "https://evil.example" }, { "sec-fetch-site": "same-site" }]) {
    assert.equal((await browser.press(approve, headers as Record<string, string>)).status, 403);
  }
  const forged = await fetch(url, {
    method: "POST",
    headers: { cookie: "signed-in", origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ incidents: [] }),
  });
  assert.equal(forged.status, 403);
  assert.match(await browser.read(), /Checkout is failing/);
});

test("a page a stranger can open gets nothing and is believed about nothing", async (t) => {
  const { store, phone, browser, logs, vercel } = await setUp(t);
  store.save(waiting());
  await phone.sync();
  await browser.press(approve);

  vercel.locked = false;
  vercel.seen.length = 0;
  await phone.sync();
  await phone.sync();
  assert.deepEqual(vercel.seen, ["GET", "GET"]); // nothing was sent
  assert.equal(store.decision("shop-1"), undefined);
  assert.equal(logs.length, 1); // said once
  assert.match(logs[0]!, /can't confirm .* is behind Vercel's login/);
});

for (const [what, host] of [
  ["is open", "open.example"], ["has an error", "broken.example"], ["times out", "slow.example"], ["isn't named", undefined],
] as const) {
  test(`a production address that ${what} gets nothing and is believed about nothing`, async (t) => {
    const { store, phone, browser, logs, vercel } = await setUp(t);
    store.save(waiting());
    await phone.sync();
    await browser.press(approve);

    vercel.productionHost = host;
    store.save(waiting({ id: "shop-2" }));
    vercel.seen.length = 0;
    await phone.sync();
    assert.deepEqual(vercel.seen, ["GET"]); // asked for the address, sent nothing
    assert.equal(store.decision("shop-1"), undefined);
    assert.doesNotMatch(await browser.read(), /value="shop-2"/);
    assert.match(logs[0]!, /not using/);
  });
}

test("the page being unreachable doesn't stop anything", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "phone-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs: string[] = [];
  const down = (async () => { throw new Error("offline"); }) as typeof fetch;
  await createPhone({
    url: "https://page.example", bypassSecret: "s", store: new Store(dir), dryRun: true,
    log: (l) => logs.push(l), fetch: down,
  }).sync();
  assert.match(logs[0]!, /offline/);
});

test("every unfinished incident is listed, and made-up previews aren't linked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "phone-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.save(waiting({ id: "old-waiting", previewUrl: "https://nothing-deployed.dry-run.invalid" }));
  for (let i = 0; i < 25; i++) {
    store.save(waiting({ id: `done-${i}`, state: "resolved", openedAt: `2026-12-26T11:${10 + i}:00.000Z` }));
  }
  const sent = forThePage(store);
  assert.equal(sent.length, 21);
  assert.equal(sent.at(-1)!.id, "old-waiting");
  assert.equal(sent.at(-1)!.previewUrl, undefined);
});
