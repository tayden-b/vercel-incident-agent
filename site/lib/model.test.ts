import assert from "node:assert/strict";
import { test } from "node:test";
import { NotCharged, openRouter, type ModelRequest } from "./model.ts";
import { redisStorage } from "./storage.ts";

const request: ModelRequest = {
  system: "s", prompt: "p", schema: {}, maxOutputTokens: 100, inputUsdPerMTok: 1, outputUsdPerMTok: 5,
};

test("asks OpenRouter with a price limit and a length limit, and reads the cost", async () => {
  let sent: any;
  const fake = (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(init.body as string);
    return Response.json({ choices: [{ message: { content: "{}" } }], usage: { cost: 0.002 } });
  }) as typeof fetch;

  assert.deepEqual(await openRouter("k", "some/model", fake)(request), { text: "{}", costUsd: 0.002 });
  assert.equal(sent.max_tokens, 100);
  assert.deepEqual(sent.provider, { require_parameters: true, max_price: { prompt: 1, completion: 5, request: 0 } });
});

test("knows which refusals cost nothing", async () => {
  const answering = (status: number) => openRouter("k", "m", (async () => new Response("", { status })) as typeof fetch);
  await assert.rejects(answering(402)(request), NotCharged);
  await assert.rejects(answering(502)(request), (error) => !(error instanceof NotCharged));
});

test("counts in the database in one step", async () => {
  const sent: unknown[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return Response.json({ result: 7 });
  }) as typeof fetch;
  assert.equal(await redisStorage("https://db.example", "t", fake).add("k", 7, 60), 7);
  assert.deepEqual(sent, [["INCRBY", "k", 7], ["EXPIRE", "k", 60]]);
});
