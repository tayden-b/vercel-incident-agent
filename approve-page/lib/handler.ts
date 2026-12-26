// One address does it all. A person's browser reads it (GET) and answers with
// its buttons (a form POST). The Mac asks which address is the main one (a GET
// for JSON), then sends JSON and gets the answers back.
//
// There's no password here: Vercel's login sits in front of the whole project.
// The Mac refuses to use the page if a stranger can open it.
import type { Answer, GivenAnswer, PageInfo, SyncReply, SyncRequest } from "./protocol.ts";
import type { Storage } from "./storage.ts";
import { renderPage, type Listing } from "./view.ts";

const LIST_KEY = "incidents";
const ANSWER_SECONDS = 7 * 24 * 60 * 60;
const MAX_BODY = 500_000;

const answerKey = (id: string, attempt: number) => `answer:${id}:${attempt}`;

export type HandlerOptions = { storage: Storage; productionHost?: string; now?: () => Date };

export function createHandler({ storage, productionHost, now = () => new Date() }: HandlerOptions) {
  return async (request: Request): Promise<Response> => {
    if (request.method === "GET") {
      if (request.headers.get("accept") !== "application/json") return show(request);
      const info: PageInfo = { productionHost };
      return Response.json(info, { headers: { "cache-control": "no-store" } });
    }
    if (request.method !== "POST") return text(405, "Not allowed.");

    const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim();
    if (type === "application/json") return sync(request);
    if (type === "application/x-www-form-urlencoded") return decide(request);
    return text(415, "Not understood.");
  };

  async function listing(): Promise<Listing | undefined> {
    const saved = await storage.get(LIST_KEY);
    return saved ? (JSON.parse(saved) as Listing) : undefined;
  }

  async function answerFor(id: string, attempt: number): Promise<GivenAnswer | undefined> {
    const saved = await storage.get(answerKey(id, attempt));
    return saved ? (JSON.parse(saved) as GivenAnswer) : undefined;
  }

  async function show(request: Request): Promise<Response> {
    const current = await listing();
    for (const incident of current?.incidents ?? []) {
      if (incident.state !== "waiting_for_approval") continue;
      incident.answered ??= (await answerFor(incident.id, incident.attempts))?.answer;
    }
    const stale = new URL(request.url, "https://page.invalid").searchParams.has("stale");
    return html(renderPage(current, stale ? "That fix isn't waiting for an answer any more. Nothing was recorded." : ""));
  }

  // The Mac: keep its list, and hand back what's been answered.
  async function sync(request: Request): Promise<Response> {
    // Browsers always say where a POST came from. The Mac doesn't.
    if (request.headers.has("origin")) return text(403, "Not from a browser.");
    const body = await request.text();
    if (body.length > MAX_BODY) return text(413, "Too big.");
    let sent: SyncRequest;
    try {
      sent = JSON.parse(body) as SyncRequest;
    } catch {
      return text(400, "Not JSON.");
    }
    if (!Array.isArray(sent?.incidents)) return text(400, "No list of incidents.");

    const saved: Listing = { dryRun: sent.dryRun === true, incidents: sent.incidents, sentAt: now().toISOString() };
    await storage.set(LIST_KEY, JSON.stringify(saved));

    const answers: GivenAnswer[] = [];
    for (const incident of sent.incidents) {
      if (incident.state !== "waiting_for_approval") continue;
      const answer = await answerFor(incident.id, incident.attempts);
      if (answer) answers.push(answer);
    }
    const reply: SyncReply = { answers };
    return Response.json(reply, { headers: { "cache-control": "no-store" } });
  }

  // A button.
  async function decide(request: Request): Promise<Response> {
    if (!fromThisPage(request)) return text(403, "Use the buttons on the page itself.");
    const form = new URLSearchParams(await request.text());
    const id = form.get("id") ?? "";
    const attempt = Number(form.get("attempt"));
    const answer = form.get("answer") as Answer;
    if (answer !== "approve" && answer !== "reject") return text(400, "Approve or reject.");

    const incident = (await listing())?.incidents.find((i) => i.id === id);
    if (incident?.state !== "waiting_for_approval" || incident.attempts !== attempt || incident.answered) {
      return redirect("/?stale");
    }
    const given: GivenAnswer = { id, attempt, answer, at: now().toISOString() };
    // The first answer stands, so a second tap or another phone can't flip it.
    await storage.set(answerKey(id, attempt), JSON.stringify(given), { onlyIfNew: true, seconds: ANSWER_SECONDS });
    return redirect("/");
  }
}

// Stops another website from pressing Approve with your login.
function fromThisPage(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  if (!origin || !URL.canParse(origin)) return false;
  return new URL(origin).host === request.headers.get("host");
}

function html(body: string): Response {
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}

const text = (status: number, message: string) => new Response(message, { status });
const redirect = (to: string) => new Response(null, { status: 303, headers: { location: to } });
