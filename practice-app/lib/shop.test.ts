import assert from "node:assert/strict";
import { test } from "node:test";
import { checkout } from "./checkout.ts";
import { featured, findProduct, formatPrice, products } from "./products.ts";
import { search } from "./search.ts";

test("every product has its own id", () => {
  assert.equal(new Set(products.map((p) => p.id)).size, products.length);
  assert.equal(featured.length, 10);
  assert.ok(featured.every((p) => findProduct(p.id)));
});

test("prices read as money", () => {
  assert.equal(formatPrice(905), "$9.05");
});

test("search ignores capitals and accents, and repeats nothing", () => {
  const hits = search("  Ámber OAK mug ");
  assert.deepEqual(hits.map((p) => p.id), ["amber-oak-mug"]);
  assert.deepEqual(search("amber oak mug"), hits);
  assert.deepEqual(search(""), []);
});

test("checkout turns away bad orders before charging", async () => {
  assert.equal((await checkout("nothing", 1)).status, 404);
  assert.equal((await checkout("amber-oak-mug", 0)).status, 400);
});
