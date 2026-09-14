# Roadmap

Where this project is headed and what to pick up next. Work the top unchecked
item first. When something ships, check it off and move it to Done with the date.
Keep items small enough to land as one focused PR.

## Goal

A multi-agent incident-response system I'd actually trust in front of an SRE:
a triage → parallel-diagnosis → resolution pipeline whose every step is
observable, persisted, and gated on human approval. The August 2026 rebuild
replaced the v1 single-shot analyze-and-email loop with real concurrent agents;
the goal now is live data and measured accuracy, not more features.

## Next up

- [ ] Run the eval harness with a live key (`EVAL_REPS=5 npm run eval`) and
      replace the placeholder scorecard in the README with real numbers.
- [ ] Screenshots (or a short GIF) of the war room mid-investigation in the
      README — this project demos visually or not at all.

## Later

- [ ] Live mode: ingest real Vercel runtime logs behind the same tool
      interface the scenarios implement (`signature.ts` de-dup carries over).
- [ ] Alert channel for new incidents (the v1 Slack webhook pattern, rebuilt
      against the new pipeline).
- [ ] Multi-project support (poll several Vercel projects, tag incidents).

## Done

- [x] Eval harness (2026-09-13). Ground truth on every scenario grew from
      root cause + action kind to concept keywords, forbidden action kinds,
      expected remediation, and whether escalation is warranted. Fourth
      scenario `deploy-coincidence` is a trap: a fresh deploy touched the
      failing route but the errors predate it and Stripe is down.
      `scripts/eval.ts` runs the pipeline per scenario, scores with the pure
      scorers in `src/lib/eval/score.ts` (vitest-covered), prints a scorecard,
      writes `evals/results.json`, and logs to Braintrust when
      `BRAINTRUST_API_KEY` is set. Runs offline and exits 0 without a key.
- [x] Rebuilt as a multi-agent pipeline (2026-08-19). Triage scopes the
      incident and produces distinct hypotheses; one diagnosis agent per
      hypothesis runs concurrently over read-only tools; a resolution agent
      synthesizes the RCA and proposes actions a human approves in the UI.
      Every reasoning step/tool call streams over SSE and persists to the db.
      Prisma/SQLite → Drizzle/libSQL, raw fetch → AI SDK tool loops. Retired
      with the v1 loop: the Gmail sender, the email approval tokens
      (`approval-token.ts` — approval is now an authenticated UI action, not a
      link), and the v1 Slack alert (returns later, see above). `signature.ts`
      and its tests carried forward for live-mode de-dup.
- [x] Hardened the action tokens. Minting and redemption moved out of the two
      route handlers into `src/lib/approval-token.ts`, so they test without the
      Prisma client (same trick as `signature.ts`). The expiry and single-use
      checks were already there but were a read-then-write: two clicks on the
      same link could both pass the `usedAt` check and both fire a redeploy.
      Redemption is now a conditional `updateMany` on `usedAt: null` +
      unexpired, and only a `count` of 1 counts as a claim.
      `approval-token.test.ts` covers the replay case the item asked for, plus
      two simultaneous claims racing (exactly one wins), expiry, a token aimed
      at another incident, and an unknown token. The `action` column now starts
      at `pending` and records which link was actually clicked — the approve
      route used to reject anything not already marked `approve` while the
      dismiss route quietly rewrote it. (2026-08-03)
- [x] Slack webhook as an alert channel alongside Gmail. `src/lib/slack.ts`
      posts a Block Kit message (summary, likely causes, approve/dismiss link
      buttons) to `SLACK_WEBHOOK_URL` — one env var, no OAuth; unset falls back
      to a console log, same as Gmail. The agent now fires both channels via
      `Promise.allSettled` so one failing doesn't block the other or stop the
      incident being marked notified. Split the payload into a pure
      `buildSlackMessage` so `slack.test.ts` asserts the button URLs, cause
      rendering, and title truncation with no network. (2026-07-18)
- [x] CI: typecheck + lint + tests on push (`.github/workflows/ci.yml`, runs on
      push and PR). Getting the checks green meant clearing the debt they
      surfaced: a real `bigint`/`number` mismatch in `agent.ts`, ~20 `no-explicit-any`
      lint errors (mostly `catch (error: any)` and untyped fetch state — replaced
      with a shared `src/lib/types.ts` for the incident shapes), a `@ts-ignore`
      that should have been `@ts-expect-error`, and unescaped quotes in JSX. Left
      the unused-import warnings alone — they don't fail the build. (2026-07-14)
- [x] Tests for the incident-signature/de-dup logic. Moved `generateSignature`
      and `redactMessage` out of `src/lib/incident.ts` into `src/lib/signature.ts`
      so they test without dragging in the Prisma client, then added
      `signature.test.ts` (vitest): same error groups, different stack doesn't,
      numeric ids and UUIDs collapse, path is part of the key, and the 500-char
      cap groups long stacks that share a head. Writing them surfaced one real
      quirk — a number glued to letters (`1200ms`) isn't normalized because
      `\b\d+\b` needs a boundary on both sides. (2026-07-11)
- [x] Repo hygiene: removed the committed SQLite files (`dev.db`,
      `prisma/dev.db`) and the one-off `test-db.js` script, gitignored the db
      paths, documented `prisma db push` as the setup step. (2026-07-08)
