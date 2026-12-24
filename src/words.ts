// Plain default wording for each kind of text. The real messaging can pass the
// loop its own version.
import { WATCH_MINUTES } from "./rules.ts";
import type { Incident } from "./types.ts";

export type TextKind = "rolled_back" | "fix_ready" | "needs_person" | "shipped" | "failed";
export type Words = (kind: TextKind, incident: Incident, note?: string) => string;

export const plainWords: Words = (kind, incident, note) => {
  const { project, id, diagnosis, previewUrl, signal } = incident;
  switch (kind) {
    case "rolled_back":
      return `${project}: ${signal.summary}. I rolled back to the last version. `
        + "New pushes won't go live until a deployment is promoted. Looking into why.";
    case "fix_ready":
      return `${project}: fix ready. ${diagnosis?.cause} Preview: ${previewUrl} `
        + `To ship: npm run approve ${id}`;
    case "needs_person":
      return `${project}: needs you. ${diagnosis?.cause ?? signal.summary} ${diagnosis?.forPerson ?? note ?? ""}`.trim();
    case "shipped":
      return `${project}: the fix is live, and the problem hasn't come back in ${WATCH_MINUTES} minutes.`;
    case "failed":
      return `${project}: that didn't work. ${note ?? ""} (${id})`;
  }
};
