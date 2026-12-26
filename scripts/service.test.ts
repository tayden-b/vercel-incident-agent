import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { install, LABEL, uninstall, type ServiceOptions } from "./service.ts";

// A throwaway repo, home folder and command folder. launchctl is never run.
function setUp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "incident-service-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin & tools");
  mkdirSync(bin);
  for (const name of ["node", "git", "npm", "vercel", "t3"]) writeFileSync(join(bin, name), "");
  writeFileSync(join(dir, "incident.config.json"), JSON.stringify({
    phoneNumber: "+15555550100",
    projects: [{ name: "shop", path: dir, vercelProject: "shop", url: "https://shop.example", pages: ["/"], checks: ["true"] }],
  }));
  const calls: string[] = [];
  const options: ServiceOptions = {
    root: dir, home: join(dir, "home"), path: bin, uid: 501, sleep: async () => {},
    launchctl: (args) => void calls.push(args.join(" ")),
  };
  const plist = join(dir, "home", "Library", "LaunchAgents", `${LABEL}.plist`);
  return { dir, bin, calls, options, plist };
}

test("install writes the service and starts it", async (t) => {
  const { dir, bin, calls, options, plist } = setUp(t);
  await install(options);
  const text = readFileSync(plist, "utf8");
  assert.ok(text.includes(join(dir, "src", "main.ts")));
  assert.ok(text.includes(join(bin, "node").replace("&", "&amp;")));
  assert.deepEqual(calls, [`bootout gui/501/${LABEL}`, `bootstrap gui/501 ${plist}`]);
  if (process.platform === "darwin") execFileSync("plutil", ["-lint", plist]);
});

test("install tries again while launchd lets go of the old one", async (t) => {
  const { options } = setUp(t);
  let tries = 0;
  await install({
    ...options,
    launchctl: (args) => {
      if (args[0] === "bootstrap" && ++tries < 3) throw new Error("busy");
    },
  });
  assert.equal(tries, 3);
});

test("install refuses when a command is missing, and writes nothing", async (t) => {
  const { bin, calls, options, plist } = setUp(t);
  rmSync(join(bin, "t3"));
  await assert.rejects(install(options), /Can't find t3/);
  assert.equal(existsSync(plist), false);
  assert.deepEqual(calls, []);
});

test("uninstall stops it and removes it, even if it wasn't running", async (t) => {
  const { options, plist } = setUp(t);
  await install(options);
  uninstall({ ...options, launchctl: () => { throw new Error("not loaded"); } });
  assert.equal(existsSync(plist), false);
});

test("uninstall keeps the file if the service wouldn't stop", async (t) => {
  const { options, plist } = setUp(t);
  await install(options);
  const launchctl = (args: string[]) => {
    if (args[0] === "bootout") throw new Error("wouldn't stop");
  };
  assert.throws(() => uninstall({ ...options, launchctl }), /wouldn't stop/);
  assert.equal(existsSync(plist), true);
});
