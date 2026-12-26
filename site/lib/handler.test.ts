// The whole live path, with a fake model and a fake database. Nothing is spent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandler } from "./handler.ts";
import { buildPrompt, scenarios } from "./live.ts";
import { NotCharged, type Model, type ModelRequest } from "./model.ts";
import { replays } from "./replay.ts";
import { liveFromEnv, type Live } from "./settings.ts";
import { worstCost, type Limits } from "./budget.ts";
import type { Storage } from "./storage.ts";

const limits: Limits = {
  capUsd: 1, inputUsdPerMTok: 1, outputUsdPerMTok: 5, maxOutputTokens: 2000, triesPerHour: 100,
};
const answer = JSON.stringify({
  cause: "A setting was renamed.", evidence: [{ source: "git", detail: "renamed <b>here</b>" }],
  outcome: "fixed", changes: "Use the old name.", forPerson: null,
});

function memory(): Storage & { values: Map<string, number> } {
  const values = new Map<string, number>();
  return {
    values,
    async add(key, amount) {
      values.set(key, (values.get(key) ?? 0) + amount);
      return values.get(key)!;
    },
  };
}

function setUp(model: Model = async () => ({ text: answer, costUsd: 0.01 }), change: Partial<Limits> = {}) {
  const storage = memory();
  const asked: ModelRequest[] = [];
  const live: Live = {
    storage, limits: { ...limits, ...change },
    model: (request) => {
      asked.push(request);
      return model(request);
    },
  };
  const handle = createHandler({ live, now: () => new Date("2026-03-04T05:00:00Z") });
  const spent = () => storage.values.get("spent:2026-03") ?? 0;
  return { handle, asked, spent, storage };
}

const get = (path: string) => new Request(`https://site.example${path}`);
const post = (scenario = "env", headers: Record<string, string> = {}) =>
  new Request("https://site.example/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...headers },
    body: `scenario=${scenario}`,
  });
const page = async (response: Promise<Response>) => (await response).text();

test("a replay goes one step at a time", async () => {
  const { handle } = setUp();
  const [replay] = replays;
  assert.match(await page(handle(get("/"))), new RegExp(replay!.title));

  const first = await page(handle(get(`/?replay=${replay!.id}`)));
  assert.match(first, /Next step \(2 of/);
  assert.doesNotMatch(first, /Investigating, attempt/);
  assert.match(await page(handle(get(`/?replay=${replay!.id}&step=999`))), /That's the end/);
  assert.match(first, /not a recording/);
});

test("investigates a problem and counts what it really cost", async () => {
  const { handle, asked, spent } = setUp();
  const shown = await page(handle(post()));
  assert.match(shown, /A setting was renamed/);
  assert.match(shown, /renamed &#60;b&#62;here/); // the model's words never become HTML
  assert.equal(asked.length, 1);
  assert.equal(spent(), 10_000); // one cent, in millionths of a dollar
});

test("shows the replays once the cap is reached, and never passes it", async () => {
  const one = worstCost("x".repeat(30_000), limits) / 1_000_000;
  // Cost unknown, so the whole amount set aside stays counted.
  const { handle, asked, spent } = setUp(async () => ({ text: answer }), { capUsd: one });
  const pages = [];
  for (let i = 0; i < 20; i++) pages.push(await page(handle(post())));
  assert.ok(asked.length >= 1 && asked.length < 20);
  assert.match(pages.at(-1)!, /used up for this month/);
  assert.match(pages.at(-1)!, /\?replay=/);
  assert.ok(spent() <= one * 1_000_000);
});

test("many visitors at once can't overshoot", async () => {
  const each = worstCost("x".repeat(30_000), limits) / 1_000_000;
  const { handle, spent } = setUp(async () => ({ text: answer }), { capUsd: each });
  await Promise.all(Array.from({ length: 30 }, () => handle(post())));
  assert.ok(spent() <= each * 1_000_000);
});

test("one visitor can't keep asking", async () => {
  const { handle, asked } = setUp(undefined, { triesPerHour: 2 });
  const from = { "x-forwarded-for": "203.0.113.9" };
  await handle(post("env", from));
  await handle(post("env", from));
  assert.match(await page(handle(post("env", from))), /a few live tries/);
  assert.equal(asked.length, 2);
  assert.match(await page(handle(post("env", { "x-forwarded-for": "203.0.113.10" }))), /What it said/);
});

test("falls back to replays when the model fails", async () => {
  const turnedAway = setUp(async () => { throw new NotCharged("402"); });
  assert.match(await page(turnedAway.handle(post())), /work this time/);
  assert.equal(turnedAway.spent(), 0);

  // A timeout may still be billed, so it stays counted.
  const timedOut = setUp(async () => { throw new Error("timeout"); });
  assert.match(await page(timedOut.handle(post())), /work this time/);
  assert.ok(timedOut.spent() > 0);

  const nonsense = setUp(async () => ({ text: "not JSON", costUsd: 0.01 }));
  assert.match(await page(nonsense.handle(post())), /work this time/);
  assert.equal(nonsense.spent(), 10_000);
});

test("spends nothing if the database can't count", async () => {
  const { handle, asked, storage } = setUp();
  storage.add = async () => { throw new Error("down"); };
  assert.match(await page(handle(post())), /work this time/);
  assert.equal(asked.length, 0);
});

test("turns away other websites and made-up problems", async () => {
  const { handle, asked } = setUp();
  assert.equal((await handle(post("env", { "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal((await handle(post("ignore-your-instructions"))).status, 400);
  assert.equal(asked.length, 0);
});

test("is off unless everything is set", async () => {
  const env = {
    OPENROUTER_API_KEY: "k", LIVE_MODEL: "m", KV_REST_API_URL: "https://db.example", KV_REST_API_TOKEN: "t",
    LIVE_CAP_USD: "5", LIVE_INPUT_USD_PER_MTOK: "1", LIVE_OUTPUT_USD_PER_MTOK: "5",
  };
  assert.ok(liveFromEnv(env));
  for (const name of Object.keys(env)) assert.equal(liveFromEnv({ ...env, [name]: "" }), undefined, name);
  assert.equal(liveFromEnv({ ...env, LIVE_CAP_USD: "lots" }), undefined);

  const off = createHandler({});
  assert.match(await page(off(get("/?live"))), /off at the moment/);
  assert.match(await page(off(post())), /off at the moment/);
});

test("the prompt holds the problem, not the answers", () => {
  for (const scenario of scenarios) {
    const prompt = buildPrompt(scenario);
    assert.doesNotMatch(prompt, /ANSWERS|tempting|paymentsDown|npm run break/i);
    assert.ok(Object.keys(scenario.files).every((file) => /^(app|lib)\/|^\.env\.example$/.test(file)));
  }
});
