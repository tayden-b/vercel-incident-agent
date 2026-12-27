// What's allowed, as plain functions. The loop asks before it acts, and the
// code that changes Vercel must ask too.
import type { StoredIncident } from "./store.ts";
import type { Deployment, Signal } from "./types.ts";

export const MAX_ATTEMPTS = 2;
export const WATCH_MINUTES = 10;
export const DEPLOY_WAIT_MINUTES = 30;  // longer than this to go live, and a person looks
export const NEW_DEPLOY_MINUTES = 60; // older than this, a deploy isn't the suspect
export const QUIET_MINUTES = 30;      // silent this long, a repeat counts as new
const ONE_RELEASE_MINUTES = 15;

export type Answer = { ok: boolean; reason: string };
export type RollBackAnswer = Answer & { to?: string }; // the deployment to go back to
const yes = (reason: string): Answer => ({ ok: true, reason });
const no = (reason: string): Answer => ({ ok: false, reason });

export function minutesBetween(from: string, to: Date): number {
  return (to.getTime() - Date.parse(from)) / 60_000;
}

// What visitors get now. After a rollback that isn't the newest build.
export function liveNow(deployments: Deployment[]): Deployment | undefined {
  return deployments.find((d) => d.live);
}

// Two cases only: a new release is broken, or our own fix didn't work.
// It gives the same answer while the rollback it allowed is being made, so the
// code that changes Vercel can ask again with what's in the store.
export function mayRollBack(
  project: string,
  deployments: Deployment[],
  incidents: StoredIncident[],
  now: Date,
): RollBackAnswer {
  const live = liveNow(deployments);
  if (!live) return no("nothing is live");

  const mine = incidents.filter((i) => i.project === project);

  const failedFix = mine.find(
    (i) => i.state === "watching" && i.progress.stillBroken && i.progress.shipped === live.id,
  );
  if (failedFix) {
    // The build just before ours may be the bad release, so go back to what was live.
    const to = failedFix.progress.liveBefore;
    return to ? { ...yes("our fix is live and the problem is still there"), to }
              : no("I don't know what was live before the fix");
  }

  const before = deployments.find(
    (d) => d.target === "production" && d.state === "ready" && d.createdAt < live.createdAt,
  );
  if (!before) return no("there's no earlier version to go back to");

  const alreadyDone = mine.some((i) => i.progress.rolledBackFrom === live.id && i.progress.rollback === "done");
  if (alreadyDone) return no("this release was already rolled back");
  if (minutesBetween(live.createdAt, now) > NEW_DEPLOY_MINUTES) return no("the live version isn't new");
  if (mine.some((i) => [i.signal.deploymentId, i.progress.rolledBackFrom].includes(before.id))) return no("the earlier version had problems too");

  const blamesLive = mine.some(
    (i) => i.state === "investigating" && startedWith(i.signal, live),
  );
  return blamesLive ? { ...yes("the new release is broken and the one before was healthy"), to: before.id }
                    : no("the problem didn't start with the new release");
}

function startedWith(signal: Signal, live: Deployment): boolean {
  // A failed build never went live.
  if (signal.kind === "deploy_failed") return false;
  if (signal.deploymentId && signal.deploymentId !== live.id) return false;
  // Errors from before the release mean the release didn't cause them.
  return !signal.logs.some((line) => line.level === "error" && line.at < live.createdAt);
}

export function isSafeBranch(branch: string): boolean {
  // No leading "-" (git would read it as an option), and never a main branch.
  return /^[a-z0-9][a-z0-9._/-]*$/i.test(branch) && !branch.includes("..")
    && !["main", "master", "production", "HEAD"].includes(branch);
}

export function mayPreview(branch: string): Answer {
  return isSafeBranch(branch) ? yes("it's a fix branch") : no(`"${branch}" isn't a safe fix branch`);
}

// Shipping needs a person's yes, which is what puts an incident in "shipping".
export function mayShip(incident: StoredIncident | undefined, branch: string): Answer {
  if (incident?.state !== "shipping") return no("nobody has approved this");
  if (incident.diagnosis?.outcome !== "fixed" || incident.diagnosis.branch !== branch) {
    return no("this isn't the branch that was approved");
  }
  if (!incident.progress.checked || !incident.previewUrl) return no("the fix hasn't been checked");
  return mayPreview(branch);
}

// Does this signal belong to an incident we already have?
export function belongsTo(signal: Signal, incident: StoredIncident, now: Date): boolean {
  if (signal.project !== incident.project || !stillCounts(incident, now)) return false;
  if (signal.key === incident.signal.key) return !brokeAgain(signal, incident);
  // A finished incident only soaks up its own problem. Anything else is new.
  if (["resolved", "rejected", "needs_person"].includes(incident.state)) return false;
  if (!signal.deploymentId) return false;
  // Our fix broke something else.
  if (signal.deploymentId === incident.progress.shipped) return true;
  // One bad release often shows up in more than one way at once.
  return signal.deploymentId === incident.signal.deploymentId
    && minutesBetween(incident.openedAt, now) <= ONE_RELEASE_MINUTES;
}

// We gave up on this incident, but had put a working version back. So the same
// problem on a release we've not seen is a new one, and needs a new rollback.
function brokeAgain(signal: Signal, incident: StoredIncident): boolean {
  if (!["rejected", "needs_person"].includes(incident.state) || !incident.rolledBackTo || !signal.deploymentId) return false;
  return ![incident.signal.deploymentId, incident.rolledBackTo, incident.progress.shipped].includes(signal.deploymentId);
}

// Whether an incident still soaks up repeats of its problem.
function stillCounts(incident: StoredIncident, now: Date): boolean {
  const recent = minutesBetween(incident.signal.seenAt, now) <= QUIET_MINUTES;
  switch (incident.state) {
    case "rejected":
    case "needs_person":
      // Otherwise a problem nobody has fixed would reopen every two minutes.
      return recent;
    case "resolved":
      // A shipped fix that breaks again is news. "Not a problem" is not.
      return incident.diagnosis?.outcome === "not_a_problem" && recent;
    default:
      return true;
  }
}
