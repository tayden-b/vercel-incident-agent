// One address does it all: GET "/" for the list, "/?replay=id&step=n" for a
// replay, "/?live" for the choices, and a form POST to investigate one.
import { createHash } from "node:crypto";
import { investigate, scenarios, type LiveResult } from "./live.ts";
import { replays } from "./replay.ts";
import type { Live } from "./settings.ts";
import { homePage, livePage, replayPage, resultPage } from "./view.ts";

const INSTEAD: Record<Exclude<LiveResult["kind"], "found">, string> = {
  used_up: "The budget for live investigations is used up for this month. Here are the replays instead.",
  too_often: "You've had a few live tries this hour. Here are the replays instead.",
  failed: "The live investigation didn't work this time. Here are the replays instead.",
};

export function createHandler({ live, now = () => new Date() }: { live?: Live; now?: () => Date }) {
  const home = (message?: string) => html(homePage(replays, !!live, message));

  return async (request: Request): Promise<Response> => {
    if (request.method === "GET" || request.method === "HEAD") {
      const query = new URL(request.url, "https://site.invalid").searchParams;
      if (query.has("live")) return live ? html(livePage(scenarios)) : home("Live investigations are off at the moment.");
      const replay = replays.find((r) => r.id === query.get("replay"));
      if (!replay) return home();
      const step = Math.trunc(Number(query.get("step") ?? 1)) || 1;
      return html(replayPage(replay, Math.min(Math.max(step, 1), replay.steps.length)));
    }
    if (request.method !== "POST") return new Response("Not allowed.", { status: 405 });

    // Stops other websites from spending the budget through their visitors.
    if (!fromThisSite(request)) return new Response("Use the buttons on the site itself.", { status: 403 });
    if (!live) return home("Live investigations are off at the moment.");
    if (Number(request.headers.get("content-length")) > 1000) return new Response("Too big.", { status: 413 });

    const form = new URLSearchParams(await request.text());
    const scenario = scenarios.find((s) => s.id === form.get("scenario"));
    if (!scenario) return new Response("Pick one of the problems.", { status: 400 });

    const result = await investigate(live, scenario, visitorOf(request), now());
    return result.kind === "found" ? html(resultPage(scenario, result.finding)) : home(INSTEAD[result.kind]);
  };
}

// Vercel sets this header itself. Only a short fingerprint of it is kept.
function visitorOf(request: Request): string {
  const address = (request.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim();
  return createHash("sha256").update(address).digest("hex").slice(0, 16);
}

function fromThisSite(request: Request): boolean {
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
    },
  });
}
