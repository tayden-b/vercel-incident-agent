// The seven steps. Each step saves what it did before the next one starts, so
// the loop can be stopped at any point and carry on where it was.
import { randomBytes } from "node:crypto";
import {
  belongsTo, DEPLOY_WAIT_MINUTES, isSafeBranch, liveNow, MAX_ATTEMPTS, mayPreview, mayRollBack, mayShip, minutesBetween,
  QUIET_MINUTES, WATCH_MINUTES,
} from "./rules.ts";
import type { Store, StoredIncident } from "./store.ts";
import type { Investigator, LogLine, Messenger, PageCheck, Project, Signal, Vercel } from "./types.ts";
import { isPretend } from "./vercel/dry-run.ts";
import { plainWords, type TextKind, type Words } from "./words.ts";

// Problems seen since a time. An empty list means all is well; throw if you
// couldn't look, so silence isn't mistaken for health.
export type Watch = (p: Project, since: Date) => Promise<Signal[]>;
export type RunChecks = (p: Project, branch: string) => Promise<{ ok: boolean; detail: string }>;

export type Deps = {
  projects: Project[];
  store: Store;
  vercel: Vercel;
  investigator: Investigator;
  messenger: Messenger;
  pages: PageCheck;
  watch: Watch;
  runChecks: RunChecks;
  words?: Words;
  now?: () => Date;
};

const BUILD_FAILED = "The fix didn't build in production. It's already in the main branch.";
const KEPT_LOG_LINES = 500;
const FIRST_LOOK_MINUTES = 60; // the free plan keeps logs for an hour

// One round: look at every project, then move each incident as far as it can go.
export async function tick(deps: Deps): Promise<void> {
  for (const project of deps.projects) {
    const looked = await look(deps, project);
    for (const incident of deps.store.list()) {
      if (incident.project !== project.name) continue;
      try {
        await advance(deps, project, incident.id, looked);
      } catch (error) {
        // Everything done so far is saved. The next round tries again.
        console.error(`${incident.id}: ${message(error)}`);
      }
    }
  }
}

const clock = (deps: Deps): Date => deps.now?.() ?? new Date();

// Steps 1 and 2: watch, and decide if it's new. Says whether we could look.
async function look(deps: Deps, project: Project): Promise<boolean> {
  const startedAt = clock(deps);
  const since = deps.store.lastChecked(project.name)
    ?? new Date(startedAt.getTime() - FIRST_LOOK_MINUTES * 60_000);
  let signals: Signal[];
  try {
    signals = await deps.watch(project, since);
  } catch (error) {
    console.error(`Couldn't check ${project.name}: ${message(error)}`);
    return false;
  }
  for (const signal of signals) record(deps, signal);
  // Only after the signals are saved.
  deps.store.setLastChecked(project.name, startedAt);
  return true;
}

function record(deps: Deps, signal: Signal): void {
  const now = clock(deps);
  const incidents = deps.store.list();
  const existing = incidents.findLast((i) => belongsTo(signal, i, now))
    ?? incidents.findLast((i) => alsoBelongsTo(signal, i, now));

  if (!existing) {
    const stamp = now.toISOString().replace(/\D/g, "").slice(0, 14);
    const incident: StoredIncident = {
      id: `${signal.project}-${stamp}-${randomBytes(2).toString("hex")}`,
      project: signal.project,
      signal,
      openedAt: now.toISOString(),
      state: "open",
      attempts: 0,
      timeline: [],
      progress: { outbox: [] },
    };
    note(deps, incident, `Found: ${signal.summary}`);
    deps.store.save(incident);
    return;
  }

  if (existing.state === "watching" && showsFixFailed(signal, existing)) existing.progress.stillBroken = true;

  // Keep the lines: Vercel only holds them for an hour.
  existing.signal.logs = mergeLogs(existing.signal.logs, signal.logs);
  existing.signal.seenAt = signal.seenAt;
  deps.store.save(existing);
}

// Repeats that the rules can't see, and that mustn't start a second job.
function alsoBelongsTo(signal: Signal, incident: StoredIncident, now: Date): boolean {
  if (signal.project !== incident.project) return false;
  // Our own fix failing to build, however long ago we gave up on it.
  if (signal.kind === "deploy_failed" && signal.deploymentId && signal.deploymentId === incident.progress.shipped) {
    return true;
  }
  // A dry run leaves the problem in place, so it keeps showing up.
  if (incident.state !== "resolved" || incident.diagnosis?.outcome !== "fixed" || !isPretend(incident.previewUrl)) return false;
  if (minutesBetween(incident.signal.seenAt, now) > QUIET_MINUTES) return false;
  return signal.key === incident.signal.key
    || (!!signal.deploymentId && signal.deploymentId === incident.signal.deploymentId);
}

function showsFixFailed(signal: Signal, incident: StoredIncident): boolean {
  const { shipped, shippedAt } = incident.progress;
  // It names our deployment, so it can't be the old version talking.
  if (signal.deploymentId === shipped || signal.logs.some((l) => l.deploymentId === shipped)) return true;
  // Until the fix is live, the old version is still the one failing.
  if (!shippedAt) return false;
  // Lines written before then don't count against it.
  return signal.logs.length === 0 || signal.logs.some((l) => l.at >= shippedAt);
}

function mergeLogs(kept: LogLine[], added: LogLine[]): LogLine[] {
  const all = new Map([...kept, ...added].map((line) => [JSON.stringify(line), line]));
  // The first lines show how it began, so those are the ones to keep.
  return [...all.values()].slice(0, KEPT_LOG_LINES);
}

async function advance(deps: Deps, project: Project, id: string, looked: boolean): Promise<void> {
  for (;;) {
    await sendTexts(deps, id);
    const incident = deps.store.get(id)!;
    if (!(await step(deps, project, incident, looked))) return;
  }
}

// Do the next thing for an incident. False means there's nothing to do for now.
async function step(deps: Deps, project: Project, incident: StoredIncident, looked: boolean): Promise<boolean> {
  switch (incident.state) {
    case "open":
      incident.state = "investigating";
      deps.store.save(incident);
      return true;
    case "investigating":
      if (incident.progress.rollback !== "done") await limitDamage(deps, project, incident);
      else if (!incident.progress.investigated) await investigate(deps, project, incident);
      else await checkFix(deps, project, incident);
      return true;
    case "waiting_for_approval":
      return readAnswer(deps, incident);
    case "shipping":
      await ship(deps, project, incident);
      return true;
    case "watching":
      return watchFix(deps, project, incident, looked);
    default:
      return false; // resolved, needs_person and rejected are finished
  }
}

// Step 3: roll back a new release that's broken.
async function limitDamage(deps: Deps, project: Project, incident: StoredIncident): Promise<void> {
  const { progress } = incident;

  // We were stopped mid-rollback. Trying again could go back two versions.
  if (progress.rollback === "started") {
    progress.rollback = "done";
    say(deps, incident, "failed", "I was stopped while rolling back. Check which version is live.");
    deps.store.save(incident);
    return;
  }

  const deployments = await deps.vercel.deployments(project);
  const allowed = mayRollBack(project.name, deployments, deps.store.list(), clock(deps));
  if (!allowed.ok || !allowed.to) {
    progress.rollback = "done";
    note(deps, incident, `No rollback: ${allowed.reason}.`);
    deps.store.save(incident);
    return;
  }

  progress.rollback = "started";
  progress.rolledBackFrom = liveNow(deployments)!.id; // so no other incident rolls this release back
  note(deps, incident, `A rollback is needed: ${allowed.reason}.`);
  deps.store.save(incident);

  try {
    const restored = await deps.vercel.rollBack(project, allowed.to);
    if (isPretend(restored.url)) note(deps, incident, "Dry run: nothing was rolled back.");
    else incident.rolledBackTo = restored.id;
    say(deps, incident, "rolled_back");
  } catch (error) {
    note(deps, incident, `Rollback failed: ${message(error)}`);
    say(deps, incident, "failed", "I couldn't roll back. The broken version may still be live.");
  }
  progress.rollback = "done";
  deps.store.save(incident);
}

// Step 4: ask Claude for the cause and a fix.
async function investigate(deps: Deps, project: Project, incident: StoredIncident): Promise<void> {
  if (incident.attempts >= MAX_ATTEMPTS) {
    giveUp(deps, incident, `I tried ${MAX_ATTEMPTS} times without a working fix.`);
    return;
  }
  // Counted before it starts, so restarts can't investigate forever.
  incident.attempts += 1;
  note(deps, incident, `Investigating, attempt ${incident.attempts}.`);
  deps.store.save(incident);

  try {
    incident.diagnosis = await deps.investigator.investigate(project, incident);
  } catch (error) {
    note(deps, incident, `The investigation failed: ${message(error)}`);
    deps.store.save(incident);
    return; // the next step tries again, up to the limit
  }
  incident.progress.investigated = true;
  note(deps, incident, `Cause: ${incident.diagnosis.cause}`);
  deps.store.save(incident);
}

// Steps 5 and 6: check the fix ourselves, then tell the person.
async function checkFix(deps: Deps, project: Project, incident: StoredIncident): Promise<void> {
  const diagnosis = incident.diagnosis!;

  if (diagnosis.outcome === "needs_person") {
    incident.state = "needs_person";
    say(deps, incident, "needs_person");
    deps.store.save(incident);
    return;
  }
  if (diagnosis.outcome === "not_a_problem") {
    incident.state = "resolved";
    note(deps, incident, "Not a problem.");
    // A rollback blocks new pushes, so the person has to hear about this one.
    if (incident.rolledBackTo) say(deps, incident, "needs_person", "Promote a deployment when you're ready.");
    deps.store.save(incident);
    return;
  }

  const branch = diagnosis.branch ?? "";
  if (!isSafeBranch(branch) || !mayPreview(branch).ok) {
    attemptFailed(deps, incident, "There was no usable fix branch.");
    return;
  }

  // One thing at a time, each saved, so a restart doesn't do it again.
  if (!incident.progress.checked) {
    let checks;
    try {
      checks = await deps.runChecks(project, branch);
    } catch (error) {
      return attemptFailed(deps, incident, `Checking the fix failed: ${message(error)}`);
    }
    if (!checks.ok) return attemptFailed(deps, incident, `The project's checks failed: ${checks.detail}`);
    incident.progress.checked = true;
    note(deps, incident, "The fix passed the project's checks.");
    deps.store.save(incident);
    return;
  }

  if (!incident.previewUrl) {
    let preview;
    try {
      preview = await deps.vercel.preview(project, branch);
    } catch (error) {
      return attemptFailed(deps, incident, `The preview couldn't be deployed: ${message(error)}`);
    }
    if (preview.state !== "ready") return attemptFailed(deps, incident, "The preview didn't build.");
    incident.previewUrl = preview.url;
    note(deps, incident, isPretend(preview.url)
      ? "Dry run: no preview was deployed, so no pages were checked."
      : "Deployed a preview.");
    deps.store.save(incident);
    return;
  }

  let unopened = "";
  for (const page of isPretend(incident.previewUrl) ? [] : project.pages) {
    let result;
    try {
      result = await deps.pages.load(new URL(page, incident.previewUrl).href);
    } catch (error) {
      unopened ||= `${page}: ${message(error)}`;
      continue;
    }
    if (result.ok) continue;
    if (!couldNotCheck(result)) return attemptFailed(deps, incident, `The preview's ${page} failed: ${result.detail}`);
    unopened ||= `${page}: ${result.detail}`;
  }

  incident.state = "waiting_for_approval";
  say(deps, incident, "fix_ready");
  if (unopened) {
    note(deps, incident, `The preview couldn't be opened, so it isn't checked. ${unopened}`);
    incident.progress.outbox.push(
      `${project.name}: the preview couldn't be opened, so its pages aren't checked. Look yourself before approving ${incident.id}.`,
    );
  }
  deps.store.save(incident);
}

// Vercel's login or no connection says nothing about the fix. A timeout or a
// redirect loop might well be the fix's doing, so those still count against it.
function couldNotCheck({ status, detail }: { status: number; detail: string }): boolean {
  if (/^(behind|couldn't get past) Vercel's login/.test(detail)) return true;
  return status === 0 && detail.startsWith("could not load page") && !detail.includes("redirect");
}

function readAnswer(deps: Deps, incident: StoredIncident): boolean {
  const decision = deps.store.decision(incident.id);
  // An answer about an earlier fix doesn't count for this one.
  if (!decision || decision.attempt !== incident.attempts) return false;
  incident.state = decision.answer === "approve" ? "shipping" : "rejected";
  note(deps, incident, decision.answer === "approve" ? "Approved." : "Rejected.");
  deps.store.save(incident);
  return true;
}

// Step 7: ship what was approved.
async function ship(deps: Deps, project: Project, incident: StoredIncident): Promise<void> {
  if (incident.progress.ship === "started") {
    return giveUp(deps, incident, "I was stopped while shipping. Check what's live and the main branch.");
  }
  const branch = incident.diagnosis?.branch ?? "";
  const allowed = mayShip(incident, branch);
  if (!allowed.ok) return giveUp(deps, incident, `I didn't ship: ${allowed.reason}.`);

  const before = liveNow(await deps.vercel.deployments(project));
  if (before) incident.progress.liveBefore = before.id;
  else delete incident.progress.liveBefore;
  incident.progress.ship = "started";
  note(deps, incident, "Starting to ship the fix.");
  deps.store.save(incident);

  let shipped;
  try {
    shipped = await deps.vercel.ship(project, branch);
  } catch (error) {
    // It may have got partway, so a person has to look.
    return giveUp(deps, incident, `Shipping failed partway: ${message(error)}`);
  }
  delete incident.progress.ship;
  if (isPretend(shipped.url)) return finishDryRun(deps, incident);
  if (shipped.state === "failed") {
    incident.progress.shipped = shipped.id; // so its failed build isn't taken for a new problem
    return attemptFailed(deps, incident, BUILD_FAILED, true);
  }

  incident.state = "watching";
  incident.progress.shipped = shipped.id;
  incident.progress.shipSentAt = clock(deps).toISOString();
  note(deps, incident, "Shipped. Waiting for it to go live.");
  if (shipped.live) startWatching(deps, incident);
  deps.store.save(incident);
}

// Nothing was shipped, so there's nothing to wait for or watch.
function finishDryRun(deps: Deps, incident: StoredIncident): void {
  incident.state = "resolved";
  // `npm run incidents` shows the fix, so say there too that it stayed put.
  const diagnosis = incident.diagnosis!;
  diagnosis.changes = `Not shipped (dry run). ${diagnosis.changes ?? ""}`.trim();
  note(deps, incident, "Dry run finished: nothing was shipped, so the problem may still be there.");
  incident.progress.outbox.push(
    `[Dry run] ${incident.project}: approval received. Nothing was shipped or changed, so the problem may still be there. (${incident.id})`,
  );
  deps.store.save(incident);
}

function startWatching(deps: Deps, incident: StoredIncident): void {
  incident.progress.shippedAt = clock(deps).toISOString();
  note(deps, incident, `The fix is live. Watching for ${WATCH_MINUTES} minutes.`);
}

// Ship can return before the fix is live.
async function waitForLive(deps: Deps, project: Project, incident: StoredIncident): Promise<boolean> {
  const { shipped, shipSentAt } = incident.progress;
  const found = (await deps.vercel.deployments(project)).find((d) => d.id === shipped);
  if (found?.live) {
    startWatching(deps, incident);
    deps.store.save(incident);
  } else if (found?.state === "failed") {
    attemptFailed(deps, incident, BUILD_FAILED, true);
  } else if (minutesBetween(shipSentAt!, clock(deps)) >= DEPLOY_WAIT_MINUTES) {
    giveUp(deps, incident, `The fix still wasn't live after ${DEPLOY_WAIT_MINUTES} minutes. Check the deployment.`);
  } else {
    return false;
  }
  return true;
}

async function watchFix(deps: Deps, project: Project, incident: StoredIncident, looked: boolean): Promise<boolean> {
  const { progress } = incident;

  if (progress.undo === "started") {
    giveUp(deps, incident, "The fix didn't work and I was stopped while rolling it back. Check what's live.");
    return true;
  }

  if (!progress.shippedAt) return waitForLive(deps, project, incident);

  if (!progress.stillBroken) {
    // Healthy only if a look that began after the window ended found nothing.
    // Other incidents can take minutes, so the time now doesn't tell us that.
    const lastLook = deps.store.lastChecked(project.name);
    if (!looked || !lastLook || minutesBetween(progress.shippedAt, lastLook) < WATCH_MINUTES) return false;
    incident.state = "resolved";
    note(deps, incident, `Nothing new went wrong in ${WATCH_MINUTES} minutes.`);
    say(deps, incident, "shipped");
    deps.store.save(incident);
    return true;
  }

  const deployments = await deps.vercel.deployments(project);
  const allowed = mayRollBack(project.name, deployments, deps.store.list(), clock(deps));
  let outcome = `I didn't roll it back: ${allowed.reason}.`;
  if (allowed.ok && allowed.to) {
    progress.undo = "started";
    note(deps, incident, `Rolling back: ${allowed.reason}.`);
    deps.store.save(incident);
    try {
      incident.rolledBackTo = (await deps.vercel.rollBack(project, allowed.to)).id;
      outcome = "I rolled it back. Its code is still in the main branch.";
    } catch (error) {
      giveUp(deps, incident, `The fix didn't work and rolling back failed: ${message(error)}`);
      return true;
    }
    delete progress.undo;
  }
  attemptFailed(deps, incident, `The problem was still there after shipping. ${outcome}`, true);
  return true;
}

// Try again if there's an attempt left, otherwise hand it to the person.
function attemptFailed(deps: Deps, incident: StoredIncident, why: string, tellNow = false): void {
  note(deps, incident, why);
  if (incident.attempts >= MAX_ATTEMPTS) return giveUp(deps, incident, why);

  if (tellNow) say(deps, incident, "failed", `${why} Trying once more.`);
  incident.state = "investigating";
  delete incident.previewUrl;
  const { progress } = incident;
  delete progress.investigated;
  delete progress.checked;
  // progress.shipped stays, so a late report about that deployment still lands here.
  delete progress.shipSentAt;
  delete progress.shippedAt;
  delete progress.stillBroken;
  deps.store.save(incident);
}

function giveUp(deps: Deps, incident: StoredIncident, why: string): void {
  incident.state = "needs_person";
  note(deps, incident, why);
  say(deps, incident, "failed", why);
  deps.store.save(incident);
}

function note(deps: Deps, incident: StoredIncident, text: string): void {
  incident.timeline.push({ at: clock(deps).toISOString(), text });
}

// Queue a text. It's saved with the change it's about, so it can't get lost.
function say(deps: Deps, incident: StoredIncident, kind: TextKind, extra?: string): void {
  incident.progress.outbox.push((deps.words ?? plainWords)(kind, incident, extra));
}

// A stop between sending and saving sends a text twice. That beats losing it.
async function sendTexts(deps: Deps, id: string): Promise<void> {
  const incident = deps.store.get(id)!;
  while (incident.progress.outbox.length > 0) {
    try {
      await deps.messenger.send(incident.progress.outbox[0]!);
    } catch (error) {
      // Texting being down shouldn't stop the work.
      console.error(`Couldn't send a text: ${message(error)}`);
      return;
    }
    incident.progress.outbox.shift();
    deps.store.save(incident);
  }
}

// Error text can be long and isn't ours, so keep a short piece.
function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
