// Builds stable Signal keys so repeats of the same problem join the same
// incident, while genuinely different problems stay separate.
import { createHash } from "node:crypto";
import type { LogLine } from "../types.ts";

// Boilerplate build-wrapper lines that hide the real compiler error.
const GENERIC_BUILD_LINE =
  /^(?:error:\s*)?(?:command\s+"[^"]+"\s+exited with\s+\d+|build failed|failed to compile\.?|exited with\s+\d+|.*build worker exited with.*)$/i;

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
}

// Replaces volatile values (URLs, timestamps, ids, hashes, durations, numbers)
// with placeholders so two occurrences of the same error normalize identically.
export function normalizeMessage(raw: string): string {
  const withoutStack = stripAnsi(raw)
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s+/.test(line))
    .join(" ");

  return withoutStack
    // URLs first, before numbers/hashes inside them get split up.
    .replace(/https?:\/\/[^\s"'<>)\]]+?(?=[.,;:!?]?(?:\s|["'<>)\]]|$))/gi, "<url>")
    // ISO timestamps and dates.
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi, "<time>")
    // Standalone clock times (e.g. 12:34:56.789).
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>")
    // UUIDs.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    // Common prefixed ids (Vercel, Stripe, request/order ids) — keeps ENV_VARS intact.
    .replace(/\b(?:dpl|prj|req|team|user|usr|ord|rcpt|tx|evt|inv|cus|sub|ses|tok|trace|span|cid|rid|sid)_[a-z0-9_-]{2,}\b/gi, "<id>")
    // Hex literals like 0x7fff5fbff8c0.
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    // Hex hashes: require at least one digit for 7-15 chars so English words stay intact.
    // They share <n> with numbers: a long number looks just like a hash, and
    // "order 999999" and "order 1000000" must read the same.
    .replace(/\b(?:(?=[0-9a-f]*\d)[0-9a-f]{7,}|[0-9a-f]{16,})\b/gi, "<n>")
    // IPv4 addresses (with optional port).
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>")
    // Durations like 142ms, 1.5s, 30 seconds.
    .replace(/\b\d+(?:\.\d+)?\s*(?:ns|us|µs|μs|ms|sec(?:ond)?s?|min(?:ute)?s?|hr?s?|hours?|s)\b/gi, "<dur>")
    // Byte sizes like 128MB, 4.2 KB.
    .replace(/\b\d+(?:\.\d+)?\s*(?:[kmgt]i?b|bytes?)\b/gi, "<size>")
    // Mixed alphanumeric random ids (8+ chars with both a letter and a digit).
    .replace(/\b(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{8,}\b/gi, "<id>")
    // Plain numbers (counts, line numbers, ports, HTTP status codes).
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Strips query strings and normalizes dynamic path segments (/products/123 -> /products/<id>).
export function normalizePath(rawPath?: string): string {
  if (!rawPath) return "";
  const pathname = rawPath.split(/[?#]/, 1)[0] ?? "";
  if (!pathname) return "";
  return pathname
    .split("/")
    .map((segment) => (isDynamicSegment(segment) ? "<id>" : segment))
    .join("/");
}

function isDynamicSegment(segment: string): boolean {
  if (!segment) return false;
  if (/^\d+$/.test(segment)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  if (/^(?:dpl|prj|req|team|user|usr|ord|rcpt|tx|evt|inv|cus|sub|ses|tok)_[a-z0-9_-]{3,}$/i.test(segment)) return true;
  if (/^(?=[0-9a-f]*\d)[0-9a-f]{7,}$/i.test(segment)) return true;
  if (/^(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{8,}$/i.test(segment)) return true;
  return false;
}

export function errorKey(line: Pick<LogLine, "message" | "path">): string {
  const path = normalizePath(line.path);
  const message = normalizeMessage(line.message);
  return `errors:${path || "-"}:${shortHash(`${path}\n${message}`)}`;
}

// A line that names what's wrong, like "Type error: ..." or "error TS2339: ...".
const NAMED_ERROR = /(?:error:|error TS\d+|Module not found)/i;

// Picks the line that best says why a build failed. Wrapper lines such as
// "build worker exited" come last in the log, so a named error beats them.
export function pickBuildError(logs: LogLine[]): string | undefined {
  const lines = logs.flatMap((entry) =>
    stripAnsi(entry.message).split(/\r?\n/).map((line) => ({ level: entry.level, text: line.trim() })),
  );
  const specific = lines.filter((line) => line.text && !GENERIC_BUILD_LINE.test(line.text));
  const errors = lines.filter((line) => line.text && line.level === "error");

  return (
    specific.find((line) => NAMED_ERROR.test(line.text))
    ?? specific.findLast((line) => line.level === "error")
    ?? errors.at(-1)
  )?.text;
}

export function deployFailedKey(logs: LogLine[], fallbackDeploymentId?: string): string {
  const errorLine = pickBuildError(logs);
  if (errorLine) {
    const normalized = normalizeMessage(errorLine);
    if (normalized) return `deploy_failed:${shortHash(normalized)}`;
  }
  return `deploy_failed:${fallbackDeploymentId ?? "unknown"}`;
}

export function pageDownKey(page: string): string {
  return `page_down:${normalizePath(page) || page}`;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}
