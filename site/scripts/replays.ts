// Turns a saved incident into a replay that's safe to show a stranger. Only the
// fields named here are used, and every piece of text is scrubbed.
import type { Incident } from "../../src/types.ts";
import type { Replay, Step } from "../lib/replay.ts";

// Things we know are private: each is swapped for something harmless.
export type Private = { value: string; instead: string };

const KEPT_LOG_LINES = 5;

const PATTERNS: [RegExp, string][] = [
  [/\b(?:https?|postgres(?:ql)?|redis|mongodb(?:\+srv)?):\/\/[^\s"'<>)]+/gi, "[address]"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]"],
  [/\b[\w-]+(?:\.[\w-]+)*\.vercel\.app\b/gi, "[address]"],
  [/(?:\/Users|\/home)\/[^\s"':)]+/g, "[folder]"],
  [/\b(?:dpl|prj|team)_\w+/g, "[id]"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]"],
  [/\b(?:Bearer|Basic)\s+[\w.~+/=-]+/gi, "[secret]"],
  [/\b(?:sk|pk|rk|ghp|gho|xox[bap])[-_][\w-]{8,}/g, "[secret]"],
  // Long mixes of letters and digits are nearly always keys or ids.
  [/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}\b/gi, "[secret]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]"],
  [/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, "[ip]"],
  [/\+\d[\d ().-]{7,}\d|\(\d{3}\)\s?\d{3}[-.]\d{4}|\b\d{3}[-.]\d{3}[-.]\d{4}\b/g, "[phone]"],
];

export function scrub(text: string, known: Private[] = []): string {
  let clean = text;
  // Longest first, so a name inside an address doesn't leave the rest behind.
  for (const { value, instead } of [...known].sort((a, b) => b.value.length - a.value.length)) {
    if (value.length < 3) continue;
    clean = clean.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), () => instead);
  }
  for (const [pattern, instead] of PATTERNS) clean = clean.replace(pattern, instead);
  return clean.slice(0, 600);
}

export function toReplay(incident: Incident, id: string, known: Private[] = []): Replay {
  const clean = (text: string) => scrub(text, [...known, { value: incident.id, instead: id }]);
  const { diagnosis, signal } = incident;
  const opened = Date.parse(incident.openedAt);

  const steps: Step[] = incident.timeline.map(({ at, text }) => ({
    seconds: Math.max(0, Math.round((Date.parse(at) - opened) / 1000)),
    text: clean(text),
  }));
  if (steps[0]) {
    steps[0].lines = signal.logs.slice(0, KEPT_LOG_LINES).map((line) => clean(`${line.level} ${line.message}`));
  }
  // The evidence and the fix belong to the latest cause.
  const cause = incident.timeline.findLastIndex((entry) => entry.text.startsWith("Cause:"));
  if (diagnosis && cause >= 0) {
    steps[cause]!.lines = [
      ...diagnosis.evidence.map((e) => `${e.source}: ${e.detail}`),
      ...(diagnosis.changes ? [`Fix: ${diagnosis.changes}`] : []),
      ...(diagnosis.forPerson ? [`For the owner: ${diagnosis.forPerson}`] : []),
    ].map(clean);
  }
  return { id, title: clean(signal.summary), recorded: true, steps };
}
