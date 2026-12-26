import assert from "node:assert/strict";
import { test } from "node:test";
import { redisStorage } from "./storage.ts";

test("sends Redis commands the way Upstash expects", async () => {
  const sent: unknown[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    assert.equal(url, "https://db.example");
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer t");
    sent.push(JSON.parse(init.body as string));
    return Response.json({ result: sent.length === 1 ? null : "v" });
  }) as typeof fetch;
  const storage = redisStorage("https://db.example", "t", fake);

  assert.equal(await storage.get("k"), undefined);
  assert.equal(await storage.get("k"), "v");
  await storage.set("k", "v", { onlyIfNew: true, seconds: 60 });
  assert.deepEqual(sent.at(-1), ["SET", "k", "v", "NX", "EX", 60]);
});

test("says so when the database refuses", async () => {
  const fake = (async () => new Response("no", { status: 401 })) as typeof fetch;
  await assert.rejects(redisStorage("https://db.example", "t", fake).get("k"), /401/);
});
