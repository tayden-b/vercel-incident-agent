// The Mac's half of approving from a phone: send the page what's going on, and
// record the answers it has. The Mac always does the asking.
import type { GivenAnswer, PageIncident, SyncReply, SyncRequest } from "../../approve-page/lib/protocol.ts";
import type { Store, StoredIncident } from "../store.ts";
import { cleanInline } from "../tell/words.ts";
import { isPretend } from "../vercel/dry-run.ts";
import { createPageCheck } from "../watch/index.ts";

const SHOWN = 20;
const FINISHED = ["resolved", "needs_person", "rejected"];

export type PhoneOptions = {
  url: string;
  bypassSecret: string;   // gets the Mac past Vercel's login
  store: Store;
  dryRun: boolean;
  log?: (line: string) => void;
  fetch?: typeof globalThis.fetch;
};

export function createPhone(options: PhoneOptions): { sync(): Promise<void> } {
  const { url, bypassSecret, store, dryRun } = options;
  const doFetch = options.fetch ?? globalThis.fetch;
  const log = options.log ?? ((line: string) => console.log(line));
  const stranger = createPageCheck({ fetch: doFetch }); // no way past the login
  let lastProblem = "";

  async function exchange(): Promise<void> {
    // The login is the page's only lock. If it's off, anyone could press
    // Approve, so send nothing and believe nothing.
    const front = await stranger.load(url);
    if (front.detail !== "behind Vercel's login") {
      throw new Error(`It isn't behind Vercel's login (${front.detail}), so I'm not using it.`);
    }

    const request: SyncRequest = { dryRun, incidents: forThePage(store) };
    const response = await doFetch(url, {
      method: "POST",
      redirect: "error", // never carry the secret somewhere else
      headers: { "content-type": "application/json", "x-vercel-protection-bypass": bypassSecret },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`It answered ${response.status}. Check the bypass secret and the database.`);
    const reply = (await response.json()) as SyncReply;

    // "Standard Protection" locks other addresses but leaves this one open.
    if (reply.productionHost && (await stranger.load(`https://${reply.productionHost}/`)).ok) {
      throw new Error(`Anyone can open https://${reply.productionHost}, so I'm ignoring its answers. `
        + "Protect All Deployments.");
    }
    for (const answer of reply.answers) record(answer);
  }

  function record({ id, attempt, answer, at }: GivenAnswer): void {
    if (answer !== "approve" && answer !== "reject") return;
    const when = new Date(at);
    const incident = store.list().find((i) => i.id === id);
    // An answer about an earlier fix, or a finished incident, is ignored.
    if (incident?.state !== "waiting_for_approval" || incident.attempts !== attempt || Number.isNaN(when.getTime())) return;
    // A later answer typed on the Mac wins.
    const local = store.decision(id);
    if (local?.attempt === attempt && local.at >= when.toISOString()) return;
    store.decide(id, answer, when);
    log(`${answer === "approve" ? "Approved" : "Rejected"} from the phone: ${id}`);
  }

  return {
    // Never throws: the page being down mustn't stop the work.
    async sync() {
      try {
        await exchange();
        lastProblem = "";
      } catch (error) {
        const problem = error instanceof Error ? error.message : String(error);
        // Say it once, not every two minutes.
        if (problem !== lastProblem) log(`The approval page: ${problem}`);
        lastProblem = problem;
      }
    },
  };
}

// The newest incidents, and every one that isn't finished. No collected logs.
export function forThePage(store: Store): PageIncident[] {
  const newest = store.list().reverse();
  return newest
    .filter((incident, index) => index < SHOWN || !FINISHED.includes(incident.state))
    .map((incident) => summary(incident, store));
}

function summary(incident: StoredIncident, store: Store): PageIncident {
  const { id, project, state, openedAt, attempts, diagnosis, previewUrl, signal, timeline } = incident;
  const decision = store.decision(id);
  const short = (value: string | undefined) => cleanInline(value).slice(0, 600) || undefined;
  return {
    id, project, state, openedAt, attempts,
    summary: short(signal.summary) ?? "",
    cause: short(diagnosis?.cause),
    changes: short(diagnosis?.changes),
    forPerson: short(diagnosis?.forPerson),
    // A dry run's preview address is made up.
    previewUrl: isPretend(previewUrl) ? undefined : previewUrl,
    evidence: (diagnosis?.evidence ?? []).slice(0, 5).map((e) => short(`${e.source}: ${e.detail}`) ?? ""),
    notes: timeline.slice(-6).map((entry) => short(entry.text) ?? ""),
    answered: decision?.attempt === attempts ? decision.answer : undefined,
  };
}
