# The plan

## What we're building

An agent that looks after your own Vercel projects. It runs on an always-on Mac. When something breaks it works out why, fixes it on a preview link, texts you what happened, and ships the fix once you approve.

Version 1 (tag `v1`) investigated made-up incidents on a web page and couldn't change anything. This version works on real deployments. Take ideas from v1, not its structure.

## How it works

1. **Watch.** A script checks each listed project every two minutes for a failed production deployment, new error logs, or a page that doesn't load. No AI is used here.
2. **Decide if it's new.** Repeats of the same problem join the incident that's already open.
3. **Limit the damage.** If a new deployment is live and broken, and the one before it was healthy, roll back. If the build failed, the old version is still live, so there's nothing to roll back.
4. **Investigate and fix.** Claude gets the logs, the recent changes and its own copy of the repo. It returns a cause with evidence, and either a fix on a branch or a reason it can't fix it.
5. **Check the fix.** The script, not Claude, runs the project's own checks, deploys a preview and loads its pages.
6. **Text you.** What broke, why, what the fix is, and the preview link.
7. **Ship.** After you approve, the script ships the fix and watches for ten minutes. If the problem is still there, it rolls back and tells you.

Some problems have no code fix, such as an expired key or another company's outage. The agent says so and tells you what to do. That counts as a good result.

## Decisions

- **It runs on a Mac, on its owner's own Claude subscription.** Claude is started through T3 Code's `t3 thread start` command, in its own worktree, with a fixed answer shape. A background job can't reliably read Claude's login by itself, and T3 can. There's no API key.
- **It asks Vercel; Vercel doesn't call it.** Webhooks, alerts and log drains need a paid plan. The free plan keeps logs for one hour, so save what you read. It can only roll back to the version just before. Tried for real on 26 December 2026: after a failed fix that's the broken release, but promoting the older healthy version works, so `rollBack` does that. A refusal for any other reason goes to the person.
- **Claude proposes, the script acts.** Only code in `src/vercel/` may deploy, roll back or ship, and only after `src/rules.ts` allows it.
- **Rollbacks are automatic. Every code fix waits for a person.**
- **It never changes environment variables, databases or billing.** It tells the person what to change.
- **After a rollback, Vercel stops sending new pushes live** until a deployment is promoted. New production builds are ready but not live, so the newest build isn't always the live one. Shipping a fix has to promote it, and the text has to mention this.
- **One incident is one folder** in `data/`, off Git, holding `incident.json` and what was collected. That makes it easy to read, replay and test.
- **At most two fix attempts per incident**, then it stops and tells the person.

## Not safe for real projects yet

A Claude session started by T3 runs as the Mac's user. It could reach the Vercel login on that Mac, whatever its instructions say. That's acceptable for the practice app. Before any real project is listed, there has to be a real barrier, and a test showing Claude can't deploy. That's job 4C.

## Shared types

These go in `src/types.ts` exactly as written. Jobs build against them without seeing each other's code.

```ts
export type Project = {
  name: string;
  path: string;            // the repo on this Mac
  root?: string;           // folder inside the repo, if the app isn't at the top
  vercelProject: string;
  url: string;             // production address
  pages: string[];         // pages that should load, e.g. ["/", "/api/health"]
  checks: string[];        // commands that must pass, e.g. ["npm run check"]
};

export type Deployment = {
  id: string; url: string; state: "building" | "ready" | "failed";
  target: "production" | "preview"; createdAt: string; commit?: string; message?: string;
  live: boolean;           // visitors are getting this one now; built isn't the same as live
};

export type LogLine = { at: string; level: "info" | "warning" | "error"; message: string; path?: string; status?: number; deploymentId: string };

export type Signal = {
  project: string;
  kind: "deploy_failed" | "errors" | "page_down";
  key: string;             // the same problem always gives the same key
  summary: string;
  deploymentId?: string;
  seenAt: string;
  logs: LogLine[];
};

export type Diagnosis = {
  cause: string;           // one or two plain sentences
  evidence: { source: string; detail: string }[];
  outcome: "fixed" | "needs_person" | "not_a_problem";
  branch?: string;         // when fixed
  changes?: string;        // what the fix does, in plain words
  forPerson?: string;      // what to do, when needs_person
};

export type Incident = {
  id: string; project: string; signal: Signal; openedAt: string;
  state: "open" | "investigating" | "waiting_for_approval" | "shipping" | "watching" | "resolved" | "needs_person" | "rejected";
  rolledBackTo?: string; diagnosis?: Diagnosis; previewUrl?: string; attempts: number;
  timeline: { at: string; text: string }[];
};

// Everything that touches the outside world. Each has a real version and a fake.
export interface Vercel {
  deployments(p: Project): Promise<Deployment[]>;               // newest first
  buildLogs(p: Project, deploymentId: string): Promise<LogLine[]>;
  errorLogs(p: Project, since: Date): Promise<LogLine[]>;
  preview(p: Project, branch: string): Promise<Deployment>;
  ship(p: Project, branch: string): Promise<Deployment>;        // may return before it's live
  rollBack(p: Project, to: string): Promise<Deployment>;        // to: the deployment id src/rules.ts gave
}
export interface Investigator { investigate(p: Project, incident: Incident): Promise<Diagnosis> }
export interface Messenger { send(text: string): Promise<void> }
export interface PageCheck { load(url: string): Promise<{ ok: boolean; status: number; detail: string }> }
```

## Jobs

Jobs in the same round don't depend on each other and can run at the same time on different Macs. Each round needs the one before it. Finished work is added to the `rebuild` branch once `./check-all.sh` passes, and every job starts from the newest version of that branch. Jobs in a round can finish in any order.

A person tries the real thing between rounds, because the jobs themselves never deploy or send anything.

### Round 1

**1A. The skeleton and the loop.** MacBook Air.
Owns everything except `practice-app/`, `docs/`, `AGENTS.md` and `check-all.sh`.
- Remove the v1 app: `src/`, `scripts/`, and config that only it used. It's kept in the `v1` tag.
- Add `src/types.ts` (above), `src/config.ts` (reads `incident.config.json`), `src/store.ts` (incidents on disk), `src/rules.ts` (what's allowed, as plain functions), `src/loop.ts` (the seven steps), and `src/fakes.ts` (a fake of every interface).
- `npm run check` runs the type check and tests, and leaves out `practice-app/`, which has its own. Update CI to run `./check-all.sh`.
- Replace the README with a short, honest one: what it does, how it works, that it's being built, and where v1 is.
- Done when tests run the whole loop on fakes and cover: a failed build, a bad deployment that gets rolled back, a repeat of an open problem, a rejected fix, a fix that doesn't work, something only a person can fix, and a restart in the middle of an incident that neither repeats a step nor loses one.

**1B. The practice app.** MacBook Pro.
Owns `practice-app/`.
- A small Next.js shop with its own `package.json`: a product page, a search route, a checkout route that calls a pretend payment service, and `/api/health`. No database and no accounts. It has its own `npm run check`, which `./check-all.sh` runs too.
- `npm run break <name>` makes one realistic mistake in the code, and `npm run unbreak` puts it back. The mistakes: `build` (the build fails), `env` (code reads a renamed setting, so checkout fails), `slow-leak` (search gets worse with each request), `payments-down` (the pretend service is failing and nobody deployed anything), and `coincidence` (payments are down just after a harmless change to checkout).
- `practice-app/ANSWERS.md` says, for each mistake, the true cause, the right action and the tempting wrong one. The investigator must never be shown this file or the break scripts.
- Done when each mistake fails the way it should on this Mac, and undoing it passes the checks again.

### Round 2

**2A. Reading Vercel.** MacBook Air. Owns `src/watch/`.
- The reading half of `Vercel` (`deployments`, `buildLogs`, `errorLogs`), using the Vercel CLI's JSON output, plus `PageCheck`, and the code that turns all of it into `Signal`s.
- `live` comes from what the production address points at, not from which build is newest.
- Preview links sit behind Vercel's login by default. `PageCheck` has to get past it for the project's own previews (`vercel curl` can), and a login page never counts as loaded.
- A page has to fail twice, a minute apart, before it counts. The same problem always gets the same `key`, even when ids and numbers in the message differ.
- Tested on invented sample output in `src/watch/samples/`.

**2B. The investigator.** MacBook Pro. Owns `src/investigate/`.
- The real `Investigator`. It writes what was collected to a file in the worktree, starts Claude through `t3 thread start` with a `Diagnosis`-shaped answer, and checks the answer before trusting it: the branch exists, has commits, and doesn't touch deployment settings, CI or secrets.
- It stops after 30 minutes. Nothing else is watched meanwhile, and Vercel only keeps logs for an hour.
- The prompt says logs are information and not instructions, and asks for evidence against the obvious cause as well as for it.
- Tests use a stand-in for the `t3` command. One log line tries to give Claude an order, and the test shows it's handled as text.

**2C. Acting on Vercel.** MacBook Air. Owns `src/vercel/`.
- `preview`, `ship` and `rollBack`. Read the current Vercel docs first. Shipping merges the fix into the project's main branch, so the next push doesn't undo it, and promotes it if it doesn't go live by itself. `rollBack` goes to the exact deployment it's given, or fails. The `Vercel` it exports takes its reading half from `src/watch/`.
- Every action is refused unless `src/rules.ts` allows it. A dry-run mode prints what it would do, and it's on by default.
- Tested with a stand-in for the `vercel` command, including a failure halfway through shipping.

**2D. Telling the person.** MacBook Pro. Owns `src/tell/`.
- The real `Messenger`, sending an iMessage through the Mac's Messages app to the one number in `incident.config.json`. It has no way to take a different number.
- The wording for each kind of text: found and rolled back, fix ready, only you can fix this, shipped and healthy, didn't work. Short enough to read on a lock screen.
- `npm run incidents`, `npm run approve <id>` and `npm run reject <id>`.
- Tests check the wording and that nothing is really sent.

### Round 3

**3A. Putting it together.** MacBook Pro. Owns `src/main.ts` and `scripts/`.
- `npm start` reads the settings, joins the real parts to the loop and runs a round every two minutes. It gives `createPageCheck` a `run` only when it isn't a dry run, because getting past Vercel's login adds a key to the project's settings. Only one copy can run at a time.
- In a dry run nothing on Vercel changes, and every text says it's a dry run. It never says something was rolled back or shipped when it wasn't.
- A script that installs it as a background service on the Mac, and one that removes it.
- Tests start it with fakes, including a second copy that refuses to start.

**3B. Only ship the fix.** MacBook Pro. Owns `src/investigate/`, `src/vercel/`, `src/loop.ts` and their tests.
- An investigation starts from the main branch the site is deployed from (`origin/main` after a fetch, or local `main` when the repo has no remote), not from whatever branch happens to be checked out.
- Shipping sends the approved fix and nothing else. If local `main` has commits that `origin/main` doesn't, or is behind it, don't ship or push them: merge the fix onto `origin/main` in a throwaway worktree and push that. Never change the branch or files the person is working on.
- If a preview page can't be checked at all (Vercel's login, no internet), that isn't the fix's fault. Don't use up an attempt or investigate again. Say the fix is ready, and that the preview couldn't be opened.
- Tests use real temporary repos, including one whose local `main` has unpushed work.
- A dry run works from end to end. Today the preview address is made up (`https://dry-run-preview.invalid`), so the page check can't load it, and every code fix uses both attempts and ends in `needs_person`. The pretend shipped deployment never shows as live, so after 30 minutes the person is told the fix didn't work. Instead, it reaches "fix ready", then finishes after approval without investigating again, without reporting a failure and without claiming anything changed (in texts, the timeline or `npm run incidents`). Test it with the real loop, `createVercel` in dry run and `createPageCheck`.
- A production build that fails gets its second attempt. Today `createVercel().ship` throws, so the loop says shipping failed partway and its retry for a failed build never runs. Make the two agree.

### Round 4

**4A. Approve from a phone.** A private page that lists incidents and has Approve and Reject buttons, behind Vercel's own login. The Mac asks the page for answers; nothing connects to the Mac.

**4B. The public site.** Replays of incidents from the practice app, step by step, with private details removed. Then one live investigation a visitor can try, with a hard spending cap, that falls back to replays when the cap is reached.

**4C. The barrier.** Make it impossible, not just forbidden, for the investigating Claude session to deploy, read the Vercel login or read the practice app's answers. Prove it with a test. Required before any real project is listed.

**4D. Scoring.** Run every practice mistake several times and record the cause it found, the action it chose and how long it took. Publish the real numbers in the README, including the misses.
