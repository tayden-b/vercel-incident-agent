// The Mac's half of approving from a phone: send the page what's going on, and
// record the answers it has. The Mac always does the asking.
import type { GivenAnswer, PageIncident, PageInfo, SyncReply, SyncRequest } from "../../approve-page/lib/protocol.ts";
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

  // The login is the page's only lock. Unless a stranger is positively asked to
  // sign in, anyone might be able to press Approve.
  async function mustBeLocked(address: string): Promise<void> {
    const seen = await stranger.load(address);
    if (seen.detail === "behind Vercel's login") return;
    throw new Error(`I can't confirm ${address} is behind Vercel's login (${seen.detail}), so I'm not using the page. `
      + "Protect All Deployments.");
  }

  async function ask(init: RequestInit & { headers: Record<string, string> }): Promise<unknown> {
    const response = await doFetch(url, {
      ...init,
      redirect: "error", // never carry the secret somewhere else
      headers: { ...init.headers, "x-vercel-protection-bypass": bypassSecret },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`It answered ${response.status}. Check the bypass secret and the database.`);
    return response.json();
  }

  async function exchange(): Promise<void> {
    await mustBeLocked(url);
    // "Standard Protection" locks other addresses but leaves the main one open,
    // so check that one too before sending anything.
    const { productionHost } = (await ask({ headers: { accept: "application/json" } })) as PageInfo;
    if (!productionHost) {
      throw new Error("It didn't say what its main address is, so I'm not using it. "
        + "Turn on System Environment Variables in the page's project.");
    }
    await mustBeLocked(`https://${productionHost}/`);

    const request: SyncRequest = { dryRun, incidents: forThePage(store) };
    const reply = (await ask({
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    })) as SyncReply;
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
