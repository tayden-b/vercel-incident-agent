# incident-agent

**Live demo: [vercel-incident-agent.vercel.app](https://vercel-incident-agent.vercel.app)** — inject a scenario, hit *Run investigation*, watch the agents work.

Multi-agent incident response for Vercel deployments. When a production incident fires, a triage agent scopes it, one diagnosis agent per hypothesis investigates concurrently, and a resolution agent synthesizes a root cause and proposes remediation — which a human approves or rejects. Every step streams live into an incident war room.

![War room: triage, three concurrent diagnosis agents, resolution, and the RCA with an executed action](docs/war-room.png)

The run above is the upstream-degradation scenario end to end: triage produced three hypotheses, one diagnosis agent confirmed the upstream outage while two ruled out the alternatives, and the resolution agent rejected a rollback (with reasons) in favor of a cache-fallback flag a human then approved.

## How an investigation runs

```
incident detected
      │
      ▼
┌─────────────┐   scopes severity + blast radius,
│   triage    │   produces 2-3 distinct hypotheses
└─────────────┘
      │ fan out, one agent per hypothesis
      ├───────────────┬───────────────┐
      ▼               ▼               ▼
┌───────────┐   ┌───────────┐   ┌───────────┐
│ diagnosis │   │ diagnosis │   │ diagnosis │   run concurrently;
│    #1     │   │    #2     │   │    #3     │   confirm or rule out
└───────────┘   └───────────┘   └───────────┘   with cited evidence
      └───────────────┴───────────────┘
                      ▼
              ┌──────────────┐   synthesizes root cause,
              │  resolution  │   proposes + rejects actions
              └──────────────┘
                      ▼
              human approves / rejects   ← the only write path
```

Each agent is the same loop: a role prompt, a set of read-only investigation tools (`query_logs`, `log_stats`, `get_deploy_diff`, `get_env`, `get_metrics`, `check_upstreams`, …), and a required `submit_report` tool whose Zod schema enforces the role's output shape. The loop ends when the agent submits. Diagnosis agents genuinely run in parallel (`Promise.all` over independent tool loops), and every reasoning step, tool call, and tool result streams to the war room over SSE while also being persisted — reload the page mid-investigation and it reconstructs from the database.

Ruling a hypothesis *out* is treated as a first-class result. The upstream-degradation scenario exists specifically to show the pipeline deciding that a rollback would do nothing and rejecting it, with reasons, in favor of a cache-fallback flag.

## What's real and what's synthetic

The agents, tools, streaming, persistence, and approval flow are real. The incidents are synthetic: a scenario is a fixture with a realistic log corpus (~60-70 lines with noise), a deploy diff, env state, metrics, and upstream statuses. The investigation tools read from the scenario in demo mode; the agents don't know the difference and the ground truth is never exposed to them. This keeps the demo reproducible and free of a dependency on a production app that's actually on fire.

Four scenarios ship today:

| Scenario | Root cause | What it demonstrates |
|---|---|---|
| Env var regression | Code renamed an env var; project settings didn't | Deploy-correlated config failure; env fix beats rollback |
| Connection pool exhaustion | Refactor created a DB client per request | Gradual degradation under load; diff reading |
| Upstream API degradation | Third-party API is down; no deploy involved | Knowing when **not** to roll back |
| Deploy coincidence (trap) | A deploy just touched the failing route — but errors predate it and the payment provider is down | Resisting the obvious wrong answer; timing evidence over correlation |

## Running it

```bash
npm install
npx drizzle-kit push        # creates local.db
echo "ANTHROPIC_API_KEY=sk-ant-..." > .env
npm run dev
```

Inject a scenario from the dashboard, open the incident, hit *Run investigation*.

Works with either provider: `ANTHROPIC_API_KEY` (default model `claude-haiku-4-5`) or `OPENAI_API_KEY` (default `gpt-4o-mini`); override with `AGENT_MODEL`. There's also an end-to-end smoke test that runs the full pipeline headless and prints the event stream:

```bash
npx tsx scripts/smoke.ts upstream-degradation
```

## Evaluation

Every scenario carries a human-authored answer key the agents never see: the root cause (as concepts the RCA must mention), the correct primary action kind, action kinds that are forbidden (a rollback that would do nothing), and whether paging a human is warranted. `npm run eval` injects each scenario, runs the full pipeline, and scores the resolution report with deterministic scorers (`src/lib/eval/score.ts`, unit-tested) — no LLM-as-judge, so a score change means the agent changed, not the judge.

| Metric | What it measures |
|---|---|
| Diagnosis | fraction of ground-truth concepts the stated root cause mentions |
| Remediation | primary action has the correct kind **and** no forbidden action appears anywhere in the proposal |
| Unnecessary escalation | runs that proposed `escalate` when the incident didn't warrant a human |

**Latest run: skipped.** The harness was built and exercised end to end, but the provider key available at build time was invalid, so no scores have been recorded yet. The scorecard below is the shape `npm run eval` prints; the numbers land once it runs with a live key (results also go to `evals/results.json`).

| Scenario             | Runs | Diagnosis | Remediation | Unnecessary escalation | Status          |
|----------------------|------|-----------|-------------|------------------------|-----------------|
| env-var-regression   | 1    | —         | —           | —                      | skipped: no key |
| connection-pool      | 1    | —         | —           | —                      | skipped: no key |
| upstream-degradation | 1    | —         | —           | —                      | skipped: no key |
| deploy-coincidence   | 1    | —         | —           | —                      | skipped: no key |

```bash
npm run eval                          # every scenario once, prints the scorecard
EVAL_REPS=5 npm run eval              # 5 runs per scenario (agents are non-deterministic)
npm run eval -- deploy-coincidence    # one scenario
BRAINTRUST_API_KEY=... npm run eval   # also logs the run as a Braintrust experiment
```

With `BRAINTRUST_API_KEY` set, the same cases and scorers are pushed through Braintrust's `Eval()` as an experiment in the `vercel-incident-agent` project, so prompt and model changes are comparable run over run. Without it the harness is fully offline; without a provider key it prints the table with every row marked `skipped: no key` and exits 0.

*Why evals:* an agent you can't score is an agent you can't change safely — every prompt tweak is a vibe until a number moves. For a team rolling this out, the scorecard is the deployment gate: it turns "does the triage agent work?" into "11/12 correct root causes, 0 false rollbacks", which is the sentence that gets an agent past a change-review board.

## Stack

Next.js (App Router) · Vercel AI SDK (`streamText` tool loops) · Drizzle + libSQL (SQLite locally, Turso in production) · Tailwind. Deploys on Vercel; the investigation route sets `maxDuration = 300` and streams for the life of the pipeline.

## Design notes

- **Structured output via a submit tool, not JSON parsing.** Each agent must call `submit_report`; the report schema is validated at the tool-call layer, so a malformed report is retried by the model rather than crashing the pipeline.
- **Events are the source of truth for the UI.** The orchestrator emits typed events; the SSE stream and the database both consume them. A dropped connection loses liveness, not data.
- **Agents propose, humans dispose.** No action executes without explicit approval through the UI. In demo mode, execution runs against the scenario sandbox and is labeled as such.
- **Scenario ground truth is held out** for eval scoring — the fixture knows the correct action kind, the agents never see it.

## Next

- Live mode: ingest real Vercel runtime logs (the tool interface is already source-agnostic)
- Run the eval harness with a live key at N=5 and publish real numbers; add a GIF of the war room
