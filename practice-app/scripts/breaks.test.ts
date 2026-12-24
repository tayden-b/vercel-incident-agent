import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appDir } from "./apply.ts";
import { breaks, outage } from "./breaks.ts";
import { copyShop } from "./copy.ts";

// Only reads files, so it is safe to run while a mistake is in place elsewhere.
test("every mistake still matches the code it edits", () => {
  if (existsSync(join(appDir, "scripts/.state.json"))) return;
  for (const [name, { shop, paymentsDown }] of Object.entries(breaks)) {
    for (const edit of [...shop, ...(paymentsDown ? [outage] : [])]) {
      const text = readFileSync(join(appDir, edit.file), "utf8");
      assert.equal(text.split(edit.find).length, 2, `${name}: ${edit.file}`);
    }
  }
});

test("a copy of the shop holds no answers", () => {
  const folder = mkdtempSync(join(tmpdir(), "shop-"));
  // Stands in for someone's private settings. The name is unique, so no real file is touched.
  const local = `.env.copy-test-${process.pid}.local`;
  writeFileSync(join(appDir, local), "PAYMENTS_URL=http://private.invalid\n");
  try {
    copyShop(folder);
    assert.ok(!existsSync(join(folder, local)), local);
    for (const hidden of ["ANSWERS.md", "README.md", "scripts", "payments-service", "node_modules"]) {
      assert.ok(!existsSync(join(folder, hidden)), hidden);
    }
    assert.ok(existsSync(join(folder, "lib/checkout.ts")));
    assert.doesNotMatch(readFileSync(join(folder, "package.json"), "utf8"), /break|payments/);
    assert.ok(existsSync(join(folder, ".env.development")));
  } finally {
    rmSync(join(appDir, local), { force: true });
    rmSync(folder, { recursive: true, force: true });
  }
});
