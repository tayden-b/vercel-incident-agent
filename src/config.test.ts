import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig, readConfig } from "./config.ts";

const example = fileURLToPath(new URL("../incident.config.example.json", import.meta.url));

test("the example settings are valid and default to a dry run", () => {
  const config = readConfig(example);
  assert.equal(config.projects.length, 1);
  assert.ok(parseConfig({ projects: config.projects }).dryRun);
});

test("bad settings are explained", () => {
  const good = readConfig(example).projects[0]!;
  assert.throws(() => parseConfig({ projects: [] }), /at least one/);
  assert.throws(() => parseConfig({ projects: [{ ...good, name: "../x" }] }), /name can only/);
  assert.throws(() => parseConfig({ projects: [{ ...good, checks: [] }] }), /at least one command/);
  assert.throws(() => parseConfig({ projects: [{ ...good, pages: ["health"] }] }), /start with \//);
  assert.throws(() => parseConfig({ projects: [good, good] }), /same name/);
});
