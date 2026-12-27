// Scores the agent on every practice mistake, on this Mac. Nothing is deployed
// and no texts are sent.
//
//   node scripts/score.ts [--runs 3] [--only env] [--rehearse]
//   node scripts/score.ts --report data/score/<file>.json
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runChecks } from "../src/checks.ts";
import { createInvestigator, DEFAULT_CLAUDE_MODEL } from "../src/investigate/index.ts";
import { createPageCheck } from "../src/watch/index.ts";
import { mistakes } from "./score/mistakes.ts";
import { rehearsalInvestigator } from "./score/rehearsal.ts";
import { report, type Scores } from "./score/report.ts";
import { scoreOnce } from "./score/run.ts";
import { localShop } from "./score/shop.ts";

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "3" },
    only: { type: "string" },
    rehearse: { type: "boolean", default: false },
    report: { type: "string" },
  },
});

if (values.report) {
  console.log(report(JSON.parse(readFileSync(values.report, "utf8")) as Scores));
} else {
  await score();
}

async function score(): Promise<void> {
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a whole number, 1 or more.");
  const chosen = mistakes.filter((m) => !values.only || m.name === values.only);
  if (!chosen.length) throw new Error(`Unknown mistake. Choose one of: ${mistakes.map((m) => m.name).join(", ")}`);

  const scores: Scores = values.rehearse
    ? { investigator: "rehearsal", results: [] }
    : { investigator: "claude", model: DEFAULT_CLAUDE_MODEL, results: [] };
  const dir = resolve(import.meta.dirname, "../data/score");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

  // Every mistake once before any twice, so stopping early still covers them all.
  for (let run = 1; run <= runs; run++) {
    for (const mistake of chosen) {
      console.log(`${mistake.name}, run ${run} of ${runs}…`);
      try {
        const result = await scoreOnce(mistake, {
          shop: localShop,
          investigator: values.rehearse ? rehearsalInvestigator(mistake) : createInvestigator(),
          runChecks,
          pages: createPageCheck(),
        });
        scores.results.push(result);
        writeFileSync(file, `${JSON.stringify(scores, null, 2)}\n`);
        console.log(`  ${result.right ? "right" : "MISSED"}: ${result.endedAs}, ${result.seconds}s`);
      } catch (error) {
        // The scoring itself failed, which says nothing about the agent.
        console.error(`  couldn't score this run: ${(error as Error).message}`);
        process.exitCode = 1;
      }
    }
  }
  console.log(`\nSaved to ${file}\n\n${report(scores)}`);
}
