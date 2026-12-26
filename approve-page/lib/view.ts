// The page itself: plain HTML with forms, so it needs no script.
import type { PageIncident, SyncRequest } from "./protocol.ts";

export type Listing = SyncRequest & { sentAt: string };
export type Shown = PageIncident;

const LABELS: Record<string, string> = {
  open: "Looking", investigating: "Investigating", waiting_for_approval: "Waiting for you",
  shipping: "Shipping", watching: "Watching", resolved: "Resolved",
  needs_person: "Needs you", rejected: "Rejected",
};

export function renderPage(listing: Listing | undefined, message = ""): string {
  const incidents = listing?.incidents ?? [];
  // The ones that need an answer go first.
  const ordered = [...incidents].sort(
    (a, b) => Number(b.state === "waiting_for_approval") - Number(a.state === "waiting_for_approval"),
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Incidents</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.45 system-ui, sans-serif; margin: 0 auto; max-width: 36rem; padding: 1rem; }
  article { border: 1px solid #8886; border-radius: .75rem; padding: 1rem; margin: 1rem 0; overflow-wrap: anywhere; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.05rem; margin: 0; }
  .quiet { opacity: .65; font-size: .875rem; }
  .buttons { display: flex; gap: .75rem; }
  .buttons button { flex: 1; font: inherit; font-weight: 600; padding: .8rem; border-radius: .6rem; border: 1px solid #8888; }
  button[value=approve] { background: #137333; border-color: #137333; color: #fff; }
</style>
</head>
<body>
<h1>Incidents</h1>
<p class="quiet">${listing ? `The Mac last checked in ${time(listing.sentAt)}.` : "The Mac hasn't checked in yet."} <a href="/">Refresh</a></p>
${listing?.dryRun ? "<p><strong>Dry run:</strong> nothing on Vercel will change.</p>" : ""}
${message ? `<p role="status"><strong>${escape(message)}</strong></p>` : ""}
${ordered.map(card).join("\n") || "<p>Nothing to show.</p>"}
</body>
</html>`;
}

function card(incident: Shown): string {
  const lines = [
    `<h2>${escape(incident.project)}: ${escape(LABELS[incident.state] ?? incident.state)}</h2>`,
    `<p class="quiet">Opened ${time(incident.openedAt)}</p>`,
    `<p>${escape(incident.summary)}</p>`,
    incident.cause ? `<p><strong>Why:</strong> ${escape(incident.cause)}</p>` : "",
    incident.changes ? `<p><strong>Fix:</strong> ${escape(incident.changes)}</p>` : "",
    incident.forPerson ? `<p><strong>Next:</strong> ${escape(incident.forPerson)}</p>` : "",
    // Only real web addresses become links.
    /^https:\/\//.test(incident.previewUrl ?? "")
      ? `<p><a href="${escape(incident.previewUrl!)}" rel="noreferrer" target="_blank">Open the preview</a></p>`
      : "",
    details("Evidence", incident.evidence),
    details("What happened", incident.notes),
  ];

  if (incident.state === "waiting_for_approval") {
    lines.push(incident.answered
      ? `<p><strong>${incident.answered === "approve" ? "Approved" : "Rejected"}.</strong> The Mac acts on it at its next check.</p>`
      : `<form method="post" action="/">
<input type="hidden" name="id" value="${escape(incident.id)}">
<input type="hidden" name="attempt" value="${incident.attempts}">
<p class="buttons"><button name="answer" value="reject">Reject</button><button name="answer" value="approve">Approve</button></p>
</form>`);
  }
  return `<article>\n${lines.filter(Boolean).join("\n")}\n</article>`;
}

function details(title: string, items: string[]): string {
  if (items.length === 0) return "";
  return `<details><summary>${title}</summary><ul>${items.map((item) => `<li>${escape(item)}</li>`).join("")}</ul></details>`;
}

function time(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "at an unknown time";
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// Causes and log text aren't ours, so none of it may become HTML.
export function escape(text: string): string {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
