// Eval harness: run the full pipeline on every scenario, score the result
// against the scenario's held-out ground truth, print a scorecard, write
// evals/results.json. With BRAINTRUST_API_KEY set, the same runs are also
// logged as a Braintrust experiment.
//
//   npm run eval                      # all scenarios, 1 rep each
//   EVAL_REPS=5 npm run eval          # 5 reps per scenario
//   npm run eval -- deploy-coincidence
//
// Without a provider key the harness still runs: it prints the scorecard
// shape with every row marked "skipped: no key" and exits 0, so the script
// is safe in CI before secrets exist.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { scenarios, type Scenario } from "../src/lib/scenarios";
import { injectScenario } from "../src/lib/inject";
import { runInvestigation } from "../src/lib/agents/orchestrator";
import { resolveModel } from "../src/lib/agents/model";
import { isUnnecessaryEscalation, scoreAll, type EvalOutput, type ScoreResult } from "../src/lib/eval/score";

// tsx does not read .env; Next does. Load it here so `npm run eval` behaves
// like `npm run dev` without a dotenv dependency. Existing env wins.
function loadDotenv(file = ".env") {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = val;
  }
}

interface CaseResult {
  scenario: string;
  rep: number;
  status: "ran" | "skipped" | "error";
  model?: string;
  durationMs?: number;
  scores?: ScoreResult[];
  unnecessaryEscalation?: boolean;
  rootCause?: string;
  primaryAction?: string;
  error?: string;
}

async function runCase(scenario: Scenario, rep: number, model: string): Promise<CaseResult> {
  const t0 = Date.now();
  try {
    const incidentId = await injectScenario(scenario);
    const result = await runInvestigation(incidentId);
    const out: EvalOutput = {
      resolution: result.resolution,
      diagnoses: result.diagnoses.map((d) => ({ hypothesis: d.hypothesis.title, report: d.report })),
    };
    const primary = out.resolution.actions.find((a) => a.isPrimary) ?? out.resolution.actions[0];
    return {
      scenario: scenario.id,
      rep,
      status: "ran",
      model,
      durationMs: Date.now() - t0,
      scores: scoreAll(out, scenario.groundTruth),
      unnecessaryEscalation: isUnnecessaryEscalation(out, scenario.groundTruth),
      rootCause: out.resolution.rootCause,
      primaryAction: primary?.kind,
    };
  } catch (err) {
    return { scenario: scenario.id, rep, status: "error", model, durationMs: Date.now() - t0, error: String(err) };
  }
}

function pct(n: number, d: number) {
  return d === 0 ? "—" : `${Math.round((100 * n) / d)}%`;
}

function scorecard(results: CaseResult[]) {
  const byScenario = new Map<string, CaseResult[]>();
  for (const r of results) byScenario.set(r.scenario, [...(byScenario.get(r.scenario) ?? []), r]);

  const header = ["Scenario", "Runs", "Diagnosis", "Remediation", "Unnecessary escalation", "Status"];
  const rows: string[][] = [];
  for (const [id, rs] of byScenario) {
    const ran = rs.filter((r) => r.status === "ran");
    if (ran.length === 0) {
      rows.push([id, String(rs.length), "—", "—", "—", rs[0].status === "skipped" ? "skipped: no key" : `error: ${rs[0].error?.slice(0, 60)}`]);
      continue;
    }
    const mean = (name: string) => ran.reduce((a, r) => a + (r.scores!.find((s) => s.name === name)?.score ?? 0), 0) / ran.length;
    const remHits = ran.filter((r) => r.scores!.find((s) => s.name === "remediation")?.score === 1).length;
    const unnecessary = ran.filter((r) => r.unnecessaryEscalation).length;
    rows.push([
      id,
      `${ran.length}${rs.length > ran.length ? ` (+${rs.length - ran.length} err)` : ""}`,
      pct(Math.round(mean("diagnosis") * ran.length * 100), ran.length * 100),
      `${remHits}/${ran.length}`,
      `${unnecessary}/${ran.length}`,
      "ran",
    ]);
  }
  const ranAll = results.filter((r) => r.status === "ran");
  if (ranAll.length) {
    const remHits = ranAll.filter((r) => r.scores!.find((s) => s.name === "remediation")?.score === 1).length;
    const diag = ranAll.reduce((a, r) => a + (r.scores!.find((s) => s.name === "diagnosis")?.score ?? 0), 0) / ranAll.length;
    const unnecessary = ranAll.filter((r) => r.unnecessaryEscalation).length;
    rows.push(["**all**", String(ranAll.length), pct(Math.round(diag * 100), 100), `${remHits}/${ranAll.length}`, `${unnecessary}/${ranAll.length}`, ""]);
  }
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(" | ")} |`;
  return [line(header), `|${widths.map((w) => "-".repeat(w + 2)).join("|")}|`, ...rows.map(line)].join("\n");
}

async function main() {
  loadDotenv();
  const only = process.argv[2];
  const reps = Math.max(1, Number(process.env.EVAL_REPS ?? 1));
  const selected = only ? scenarios.filter((s) => s.id === only) : scenarios;
  if (selected.length === 0) {
    console.error(`unknown scenario '${only}'. available: ${scenarios.map((s) => s.id).join(", ")}`);
    process.exit(1);
  }

  let model: string | undefined;
  try {
    model = resolveModel().id;
  } catch {
    model = undefined;
  }

  const results: CaseResult[] = [];
  if (!model) {
    console.log("[eval] skipped: no key — set ANTHROPIC_API_KEY or OPENAI_API_KEY to run the agents.\n");
    for (const s of selected) results.push({ scenario: s.id, rep: 1, status: "skipped" });
  } else {
    console.log(`[eval] model ${model} · ${selected.length} scenario(s) × ${reps} rep(s)\n`);
    for (const s of selected) {
      for (let rep = 1; rep <= reps; rep++) {
        process.stdout.write(`  ${s.id} #${rep} … `);
        const r = await runCase(s, rep, model);
        results.push(r);
        if (r.status === "ran") {
          console.log(`${(r.durationMs! / 1000).toFixed(0)}s  ${r.scores!.map((x) => `${x.name}=${x.score.toFixed(2)}`).join("  ")}  primary=${r.primaryAction}`);
          for (const x of r.scores!) if (x.score < 1) console.log(`      ${x.name}: ${x.detail}`);
        } else console.log(`ERROR ${r.error}`);
      }
    }
  }

  const table = scorecard(results);
  console.log(`\n${table}\n`);

  mkdirSync("evals", { recursive: true });
  const outPath = join("evals", "results.json");
  writeFileSync(outPath, JSON.stringify({ ranAt: new Date().toISOString(), model: model ?? null, reps, results }, null, 2));
  console.log(`[eval] wrote ${outPath}`);

  if (process.env.BRAINTRUST_API_KEY && model) {
    await uploadToBraintrust(results, selected, model);
  } else if (model) {
    console.log("[eval] Braintrust upload skipped (BRAINTRUST_API_KEY not set)");
  }
}

// Braintrust gets the same cases and the same scorers. The task is a lookup
// into the already-finished runs rather than a re-run, so the dashboard shows
// exactly the numbers printed above — one run, two sinks.
async function uploadToBraintrust(results: CaseResult[], selected: Scenario[], model: string) {
  const { Eval } = await import("braintrust");
  const ran = results.filter((r) => r.status === "ran");
  const byId = new Map(selected.map((s) => [s.id, s]));
  const scorerFor = (name: string) => (args: { output: CaseResult; expected: Scenario["groundTruth"] }) => {
    const s = args.output.scores?.find((x) => x.name === name);
    return { name, score: s?.score ?? 0, metadata: { detail: s?.detail } };
  };
  await Eval("vercel-incident-agent", {
    experimentName: `${model} · ${new Date().toISOString().slice(0, 16)}`,
    data: () =>
      ran.map((r) => ({
        input: { scenario: r.scenario, rep: r.rep },
        expected: byId.get(r.scenario)!.groundTruth,
        metadata: { model, durationMs: r.durationMs, primaryAction: r.primaryAction, rootCause: r.rootCause },
      })),
    task: async (input: { scenario: string; rep: number }) =>
      ran.find((r) => r.scenario === input.scenario && r.rep === input.rep)!,
    scores: [scorerFor("diagnosis"), scorerFor("remediation"), scorerFor("escalation")],
  });
  console.log("[eval] logged to Braintrust project 'vercel-incident-agent'");
}

main().catch((err) => {
  console.error("[eval] FAILED:", err);
  process.exit(1);
});
