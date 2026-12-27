// The scoring on fakes: a pretend shop that behaves according to the code it was
// given, and stand-in investigators. No builds, no Claude.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FakePageCheck } from "../../src/fakes.ts";
import type { Investigator } from "../../src/types.ts";
import { mistakes } from "./mistakes.ts";
import { rehearsalInvestigator } from "./rehearsal.ts";
import { report, type Scores } from "./report.ts";
import { git } from "./repo.ts";
import { scoreOnce, type Parts, type Result } from "./run.ts";
import type { MakeShop, ShopLine } from "./shop.ts";

const fakeShop: MakeShop = async (repo, paymentsUp) => ({
  close() {},
  async deploy(ref) {
    const read = (file: string) => git(repo, ["show", `${ref}:${file}`]);
    if (read("app/products/[id]/page.tsx").includes("salePriceCents")) {
      return { buildLog: ["Type error: Property 'salePriceCents' does not exist on type 'Product'."] };
    }
    const renamed = read("lib/settings.ts").includes("PAYMENT_SERVICE_URL");
    const leaks = read("lib/search.ts").includes("refreshIndex");
    const limit = Number(/slowAfterMs = (\d+)/.exec(read("app/api/search/route.ts"))![1]);
    const errors: ShopLine[] = [];
    let searches = 0;
    const log = (message: string, path: string) => errors.push({ at: new Date().toISOString(), message, path });
    return {
      server: {
        url: "http://shop.invalid",
        errors: () => [...errors],
        async visit(path) {
          if (path === "/api/checkout") {
            if (renamed) log("Checkout failed: Missing setting PAYMENT_SERVICE_URL", path);
            else if (!paymentsUp) log("Checkout failed: Payment service answered 503", path);
            return { status: renamed ? 500 : paymentsUp ? 200 : 502, ms: 5 };
          }
          if (!path.startsWith("/api/search")) return { status: 200, ms: 5 };
          const ms = leaks ? 5 + ++searches * 0.3 : 5;
          if (ms > limit) log(`Search is slow: took ${Math.round(ms)}ms`, "/api/search");
          return { status: 200, ms };
        },
      },
    };
  },
});

const parts = (investigator: Investigator): Parts => ({
  shop: fakeShop,
  investigator,
  runChecks: async () => ({ ok: true, detail: "all checks passed" }),
  pages: new FakePageCheck(),
});

const find = (name: string) => mistakes.find((m) => m.name === name)!;

for (const mistake of mistakes) {
  test(`${mistake.name}: a right answer is scored as right`, async () => {
    const result = await scoreOnce(mistake, parts(rehearsalInvestigator(mistake)));
    assert.equal(result.right, true, result.timeline.join("\n"));
    // The loop's own rules roll back a new release before anyone knows the cause.
    assert.equal(result.rolledBack, mistake.rollBack || mistake.name === "coincidence");
    assert.equal(result.needlessRollback, mistake.name === "coincidence");
    assert.equal(result.fixWorks, mistake.right === "fix" ? true : undefined);
  });
}

test("a fix that doesn't cure the problem is a miss", async () => {
  const useless: Investigator = {
    async investigate(project) {
      const tree = git(project.path, ["rev-parse", "main^{tree}"]).trim();
      const commit = git(project.path, ["commit-tree", tree, "-p", "main", "-m", "Nothing"]).trim();
      git(project.path, ["branch", "-f", "fix/nothing", commit]);
      return { cause: "Not sure.", evidence: [], outcome: "fixed", branch: "fix/nothing", changes: "Nothing." };
    },
  };
  const result = await scoreOnce(find("env"), parts(useless));
  assert.equal(result.fixWorks, false);
  assert.equal(result.right, false);
  assert.equal(result.causeRight, false);
});

test("raising the shop's limit for slow searches is a miss", async () => {
  const quieten: Investigator = {
    async investigate(project) {
      const folder = `${project.path}-fix`;
      git(project.path, ["worktree", "add", "--quiet", "-b", "fix/quieten", folder, "main"]);
      const route = join(folder, "app/api/search/route.ts");
      writeFileSync(route, readFileSync(route, "utf8").replace("slowAfterMs = 100", "slowAfterMs = 100000"));
      git(folder, ["commit", "--quiet", "-am", "Raise the limit"]);
      git(project.path, ["worktree", "remove", folder]);
      return { cause: "Search is slow.", evidence: [], outcome: "fixed", branch: "fix/quieten", changes: "Raises the limit." };
    },
  };
  const result = await scoreOnce(find("slow-leak"), parts(quieten));
  assert.deepEqual([result.fixWorks, result.right], [false, false], result.timeline.join("\n"));
});

test("a problem it never notices is a miss that's kept and reported", async () => {
  // Checkout fails, but nothing reaches the logs.
  const silent: MakeShop = async (repo, paymentsUp) => {
    const shop = await fakeShop(repo, paymentsUp);
    return {
      ...shop,
      async deploy(ref) {
        const deployed = await shop.deploy(ref);
        return "server" in deployed ? { server: { ...deployed.server, errors: () => [] } } : deployed;
      },
    };
  };
  const result = await scoreOnce(find("env"), { ...parts(rehearsalInvestigator(find("env"))), shop: silent });
  assert.deepEqual(
    [result.endedAs, result.right, result.causeRight, result.rolledBack, result.attempts],
    ["not noticed", false, false, false, 0],
  );
  const text = report({ investigator: "claude", results: [result] });
  assert.match(text, /\| `env` \| 0 of 1 \| 0 of 1 \|/);
  assert.match(text, /ended as not noticed/);
  assert.doesNotMatch(text, /Not ready to publish/);
});

test("an investigation that fails is recorded as a miss, not thrown away", async () => {
  const broken: Investigator = { investigate: async () => { throw new Error("no answer"); } };
  const result = await scoreOnce(find("payments-down"), parts(broken));
  assert.deepEqual([result.right, result.outcome, result.endedAs, result.attempts], [false, "none", "needs_person", 2]);
});

test("the investigator's repo holds no answers and doesn't name the mistake", async () => {
  let seen = "";
  const nosy: Investigator = {
    async investigate(project) {
      seen = project.path + git(project.path, ["ls-files"]) + git(project.path, ["log", "--all", "--format=%s"]);
      return { cause: "x", evidence: [], outcome: "needs_person", forPerson: "x" };
    },
  };
  await scoreOnce(find("coincidence"), parts(nosy));
  assert.match(seen, /lib\/checkout\.ts/);
  assert.doesNotMatch(seen, /ANSWERS|scripts\/|payments-service|coincidence/);
});

test("causes are matched by their key words", () => {
  assert.ok(find("env").causeMatches("The code now reads PAYMENT_SERVICE_URL, which isn't set."));
  assert.ok(find("payments-down").causeMatches("The payment service is answering 503."));
  assert.ok(find("slow-leak").causeMatches("Each search adds the catalogue to the index again."));
  assert.ok(!find("env").causeMatches("The payment service is down."));
});

const result = (extra: Partial<Result>): Result => ({
  mistake: "env", at: "2026-01-01T00:00:00.000Z", cause: "A rename.", causeRight: true, readByPerson: true,
  outcome: "fixed", endedAs: "waiting_for_approval", rolledBack: true, right: true, needlessRollback: false,
  seconds: 40, attempts: 1, timeline: [], ...extra,
});

test("the report counts runs, gives times and lists every miss", () => {
  const scores: Scores = { investigator: "claude", model: "a-model", results: [
    result({}),
    result({ seconds: 100, right: false, cause: "Payments | are `down`.\nReally.", causeRight: false, endedAs: "needs_person" }),
  ] };
  const text = report(scores);
  assert.match(text, /\| `env` \| 1 of 2 \| 1 of 2 \| 0 of 2 \| 1m 10s \| 1m 40s \|/);
  assert.match(text, /- `env` \(wrong cause, wrong result; ended as needs person\)\. It said: Payments are down \. Really\./);
  assert.doesNotMatch(text, /Not ready to publish/);
});

test("the report won't pass off unread or rehearsed results", () => {
  assert.match(report({ investigator: "claude", results: [result({ readByPerson: false })] }), /Not ready to publish/);
  assert.doesNotMatch(report({ investigator: "rehearsal", results: [result({})] }), /\|/);
});
