// Turns a saved incident into a replay that's safe to show a stranger. Only the
// fields named here are used, and every piece of text is scrubbed.
import { isIPv6 } from "node:net";
import type { Incident } from "../../src/types.ts";
import type { Replay, Step } from "../lib/replay.ts";

// Things we know are private: each is swapped for something harmless.
export type Private = { value: string; instead: string };

const KEPT_LOG_LINES = 5;

// Whole addresses go first. Swapping a name inside one would break it up, and
// what's left (such as the company's domain) would no longer look private.
const ADDRESSES: [RegExp, string][] = [
  [/\b(?:https?|postgres(?:ql)?|redis|mongodb(?:\+srv)?):\/\/[^\s"'<>)]+/gi, "[address]"],
  [/[\w.+-]+(?:@|%40)[\w-]+(?:\.[\w-]+)+/gi, "[email]"],
  [/\b[\w-]+(?:\.[\w-]+)*\.vercel\.app\b/gi, "[address]"],
];

const PATTERNS: [RegExp, string][] = [
  [/(?:\/Users|\/home)\/[^\s"':)]+/g, "[folder]"],
  [/\b(?:dpl|prj|team)_\w+/g, "[id]"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]"],
  [/\b(?:Bearer|Basic)\s+[\w.~+/=-]+/gi, "[secret]"],
  [/\b(?:sk|pk|rk|ghp|gho|xox[bap])[-_][\w-]{8,}/g, "[secret]"],
  // Long mixes of letters and digits are nearly always keys or ids.
  [/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}\b/gi, "[secret]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]"],
  [/\+\d[\d ().-]{7,}\d|\(\d{3}\)\s?\d{3}[-. ]?\d{4}|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/g, "[phone]"],
  // A long bare number may be a phone or an account number.
  [/(?<!\d)\d{10,}(?!\d)/g, "[number]"],
];

export function scrub(text: string, known: Private[] = []): string {
  let clean = text;
  const apply = (patterns: [RegExp, string][]) => {
    for (const [pattern, instead] of patterns) clean = clean.replace(pattern, instead);
  };
  apply(ADDRESSES);
  // Longest first, so a name inside a longer one doesn't leave the rest behind.
  for (const { value, instead } of [...known].sort((a, b) => b.value.length - a.value.length)) {
    if (value.length < 3) continue;
    clean = clean.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), () => instead);
  }
  // Before the others, which would take the IPv4 end off a mixed address.
  clean = clean.replace(/[0-9a-f]*:[0-9a-f:.]*:[0-9a-f.]*(?:%\w+)?/gi, hideIpv6);
  apply(PATTERNS);
  return clean.slice(0, 600);
}

// IPv6 has too many short forms for one pattern, so Node decides. A label can
// be stuck to the front ("de:2001:db8::1"), so try each colon as the start.
function hideIpv6(found: string): string {
  for (let start = 0; start >= 0; start = found.indexOf(":", start) + 1 || -1) {
    const address = found.slice(start).replace(/\.+$|(?<!:):$/, "");
    if (/[0-9a-f]/i.test(address) && isIPv6(address)) {
      return `${found.slice(0, start)}[ip]${found.slice(start + address.length)}`;
    }
  }
  return found;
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
