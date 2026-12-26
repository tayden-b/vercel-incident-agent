// Lock-screen wording for each kind of text the agent sends.
// Keeps every message short, plain English, and safe against untrusted log text.
import { WATCH_MINUTES } from "../rules.ts";
import type { Incident } from "../types.ts";
import type { TextKind, Words } from "../words.ts";

// Short enough to read on a phone lock screen without scrolling through a wall of text.
export const MAX_TEXT_LENGTH = 320;

export type WordsOptions = {
  // When true, every text says it's a dry run and never claims Vercel was changed.
  dryRun?: boolean;
  // The page with the Approve button. Without one, texts give the Mac command.
  approvePage?: string;
};

export function createWords(options: WordsOptions = {}): Words {
  const dryRun = options.dryRun === true;
  return (kind: TextKind, incident: Incident, note?: string): string => {
    const project = cleanInline(incident.project) || "project";
    const id = cleanInline(incident.id);
    const prefix = dryRun ? "[Dry run] " : "";

    switch (kind) {
      case "rolled_back":
        return formatRolledBack(prefix, project, incident, dryRun);
      case "fix_ready":
        return formatFixReady(prefix, project, id, incident, dryRun, options.approvePage);
      case "needs_person":
        return formatNeedsPerson(prefix, project, incident, note, dryRun);
      case "shipped":
        return formatShipped(prefix, project, dryRun);
      case "failed":
        return formatFailed(prefix, project, id, note, dryRun);
    }
  };
}

// Default wording for live runs, ready to pass into the loop as `words`.
export const tellWords: Words = createWords({ dryRun: false });

function formatRolledBack(prefix: string, project: string, incident: Incident, dryRun: boolean): string {
  const head = dryRun
    ? `${prefix}${project}: would roll back.`
    : `${project}: rolled back.`;
  const tail = dryRun
    ? "Nothing changed on Vercel. Looking into why."
    : "New pushes won't go live until promoted. Looking into why.";
  const summary = ensureSentence(cleanInline(incident.signal.summary) || "a new release is broken");

  return assembleWithBudget(
    [head],
    [{ prefix: "Found: ", text: summary }],
    [tail],
  );
}

// Minimum text space reserved per variable field (Why / Fix) before replacing
// an unusually long preview URL with a pointer to `npm run incidents`.
const MIN_FIELD_CHARS = 24;

function formatFixReady(
  prefix: string,
  project: string,
  id: string,
  incident: Incident,
  dryRun: boolean,
  approvePage: string | undefined,
): string {
  const head = `${prefix}${project}: fix ready.`;
  const cause = ensureSentence(
    cleanInline(incident.diagnosis?.cause) || cleanInline(incident.signal.summary) || "Found the cause.",
  );
  const changes = ensureSentence(cleanInline(incident.diagnosis?.changes));
  const previewUrl = cleanInline(incident.previewUrl);

  const variable: { prefix: string; text: string }[] = [{ prefix: "Why: ", text: cause }];
  if (changes) variable.push({ prefix: "Fix: ", text: changes });

  const approve = `Approve: ${approvePage ?? `npm run approve ${id}`}`;
  const approveLine = dryRun ? `Nothing changed on Vercel. ${approve}` : approve;

  const showPreview = Boolean(previewUrl) && (!dryRun || !isPlaceholderPreviewUrl(previewUrl));
  const tail: string[] = [];
  if (showPreview) {
    const previewLine = `Preview: ${previewUrl}`;
    if (fitsWithDetails([head], variable, [previewLine, approveLine])) {
      tail.push(previewLine);
    } else {
      tail.push(id ? `Preview: see npm run incidents ${id}` : "Preview: see npm run incidents");
    }
  }
  tail.push(approveLine);

  return assembleWithBudget([head], variable, tail);
}

// Checks whether fixed lines leave enough room inside MAX_TEXT_LENGTH to keep
// every detail line readable instead of squeezing out the cause or fix.
function fitsWithDetails(
  headLines: string[],
  variableLines: { prefix: string; text: string }[],
  tailLines: string[],
): boolean {
  const fixedChars =
    headLines.reduce((sum, line) => sum + line.length, 0)
    + tailLines.reduce((sum, line) => sum + line.length, 0);
  const minNewlines = Math.max(0, headLines.length + tailLines.length - 1);
  const minVariableChars = variableLines
    .filter((item) => item.text.length > 0)
    .reduce((sum, item) => sum + item.prefix.length + Math.min(item.text.length, MIN_FIELD_CHARS) + 1, 0);
  return fixedChars + minNewlines + minVariableChars <= MAX_TEXT_LENGTH;
}

function formatNeedsPerson(
  prefix: string,
  project: string,
  incident: Incident,
  note: string | undefined,
  dryRun: boolean,
): string {
  const notAProblem = incident.diagnosis?.outcome === "not_a_problem";
  const head = notAProblem
    ? `${prefix}${project}: needs you.`
    : `${prefix}${project}: only you can fix this.`;

  const what = ensureSentence(
    cleanInline(incident.diagnosis?.cause) || cleanInline(incident.signal.summary) || "Something needs a look.",
  );
  const rawAction = cleanInline(incident.diagnosis?.forPerson) || cleanInline(note);
  const action = ensureSentence(dryRun ? softenDryRunNote(rawAction) : rawAction);

  const variable: { prefix: string; text: string }[] = [{ prefix: "", text: what }];
  if (action) variable.push({ prefix: "Next: ", text: action });

  const tail = dryRun ? ["Nothing changed on Vercel."] : [];
  return assembleWithBudget([head], variable, tail);
}

function formatShipped(prefix: string, project: string, dryRun: boolean): string {
  const text = dryRun
    ? `${prefix}${project}: check finished.\nNothing changed on Vercel. No new problems in ${WATCH_MINUTES} minutes.`
    : `${project}: shipped and healthy.\nThe fix is live and nothing broke in ${WATCH_MINUTES} minutes.`;
  return text.length <= MAX_TEXT_LENGTH ? text : clipText(text, MAX_TEXT_LENGTH);
}

function formatFailed(
  prefix: string,
  project: string,
  id: string,
  note: string | undefined,
  dryRun: boolean,
): string {
  const head = `${prefix}${project}: didn't work.`;
  const rawReason = cleanInline(note) || "Check the incident.";
  const reason = ensureSentence(dryRun ? softenDryRunNote(rawReason) : rawReason);
  const tail = dryRun ? ["Nothing changed on Vercel.", `ID: ${id}`] : [`ID: ${id}`];

  return assembleWithBudget([head], [{ prefix: "", text: reason }], tail);
}

// Fits variable lines into the remaining space out of MAX_TEXT_LENGTH so the
// headline, preview URL, approve command, and incident ID are never cut off.
function assembleWithBudget(
  headLines: string[],
  variableLines: { prefix: string; text: string }[],
  tailLines: string[],
): string {
  const nonEmptyVars = variableLines.filter((item) => item.text.length > 0);
  const fullLines = [
    ...headLines,
    ...nonEmptyVars.map((item) => `${item.prefix}${item.text}`),
    ...tailLines,
  ];
  const full = fullLines.join("\n");
  if (full.length <= MAX_TEXT_LENGTH) return full;

  const fixedChars =
    headLines.reduce((sum, line) => sum + line.length, 0)
    + tailLines.reduce((sum, line) => sum + line.length, 0);

  // Reserve newlines between all kept lines.
  const totalFixedLines = headLines.length + tailLines.length;
  const minNewlines = Math.max(0, totalFixedLines - 1);
  let remaining = MAX_TEXT_LENGTH - fixedChars - minNewlines;

  if (remaining <= 0 || nonEmptyVars.length === 0) {
    const fixedOnly = [...headLines, ...tailLines].join("\n");
    return fixedOnly.length <= MAX_TEXT_LENGTH ? fixedOnly : clipText(fixedOnly, MAX_TEXT_LENGTH);
  }

  // Drop lower-priority variable lines from the end if there isn't enough room for all of them.
  let kept = [...nonEmptyVars];
  while (kept.length > 1) {
    const overhead = kept.reduce((sum, item) => sum + item.prefix.length + 1, 0);
    if (remaining - overhead >= kept.length * 16) break;
    kept = kept.slice(0, -1);
  }

  const overhead = kept.reduce((sum, item) => sum + item.prefix.length + 1, 0);
  let textBudget = remaining - overhead;
  if (textBudget < 8) {
    const fixedOnly = [...headLines, ...tailLines].join("\n");
    return fixedOnly.length <= MAX_TEXT_LENGTH ? fixedOnly : clipText(fixedOnly, MAX_TEXT_LENGTH);
  }

  const budgets = allocateBudgets(
    kept.map((item) => item.text.length),
    textBudget,
  );
  const fittedVars = kept.map((item, idx) => `${item.prefix}${clipText(item.text, budgets[idx]!)}`);

  return [...headLines, ...fittedVars, ...tailLines].join("\n");
}

// Shares a character budget across fields: short fields take only what they need,
// and longer fields split what's left fairly.
function allocateBudgets(lengths: number[], totalBudget: number): number[] {
  const result = new Array<number>(lengths.length).fill(0);
  const remainingIndexes = lengths.map((_, idx) => idx);
  let budgetLeft = totalBudget;

  while (remainingIndexes.length > 0) {
    const share = Math.floor(budgetLeft / remainingIndexes.length);
    const shortIndexes = remainingIndexes.filter((idx) => lengths[idx]! <= share);
    if (shortIndexes.length === 0) {
      for (let i = 0; i < remainingIndexes.length; i++) {
        const idx = remainingIndexes[i]!;
        // Hand any remainder to the first (highest-priority) field.
        result[idx] = share + (i === 0 ? budgetLeft - share * remainingIndexes.length : 0);
      }
      break;
    }
    for (const idx of shortIndexes) {
      result[idx] = lengths[idx]!;
      budgetLeft -= lengths[idx]!;
    }
    for (const idx of shortIndexes) {
      const pos = remainingIndexes.indexOf(idx);
      if (pos !== -1) remainingIndexes.splice(pos, 1);
    }
  }
  return result;
}

// Rewrites loop notes in dry-run mode so a dry-run text never claims something
// was rolled back or shipped when nothing on Vercel changed.
function softenDryRunNote(text: string): string {
  return text
    .replace(/\bI rolled it back\b/gi, "Would roll it back")
    .replace(/\bwhile rolling it back\b/gi, "during a dry-run rollback")
    .replace(/\bwhile rolling back\b/gi, "during a dry-run rollback")
    .replace(/\brolling back failed\b/gi, "dry-run rollback failed")
    .replace(/\bafter shipping\b/gi, "after a dry-run ship")
    .replace(/\bwhile shipping\b/gi, "during a dry-run ship")
    .replace(/\bShipping failed\b/g, "Dry-run ship failed")
    .replace(/\bPromote a deployment when you're ready\b/gi, "No rollback happened; no promotion is needed");
}

function isPlaceholderPreviewUrl(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".invalid");
  } catch {
    return false;
  }
}

// Strip ANSI escape codes, newlines, and control characters from untrusted text.
export function cleanInline(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function ensureSentence(text: string): string {
  if (!text) return "";
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  const cut = text.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace >= Math.floor(maxChars * 0.6) ? cut.slice(0, lastSpace) : cut;
  return `${base.replace(/[,:;.\s-]+$/, "")}…`;
}
