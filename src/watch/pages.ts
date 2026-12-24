// Loads a page and reports whether it answered cleanly. Network errors and
// timeouts return a failed result rather than throwing.
import type { PageCheck } from "../types.ts";

export const DEFAULT_PAGE_TIMEOUT_MS = 10_000;

export type PageCheckOptions = {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
};

export function createPageCheck(options: PageCheckOptions = {}): PageCheck {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;

  return {
    async load(url: string) {
      let response: Response;
      try {
        response = await doFetch(url, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs),
          headers: { "user-agent": "vercel-incident-agent/2" },
        });
      } catch (error) {
        return { ok: false, status: 0, detail: formatLoadError(error, timeoutMs) };
      }

      // Drain/cancel the body so Node doesn't keep sockets open.
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors once we already have the status.
      }

      const statusText = response.statusText ? ` ${response.statusText}` : "";
      return {
        ok: response.ok,
        status: response.status,
        detail: `HTTP ${response.status}${statusText}`,
      };
    },
  };
}

export const pageCheck: PageCheck = createPageCheck();

function formatLoadError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      const wait = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
      return `timed out after ${wait}`;
    }
    const cause = error.cause instanceof Error ? error.cause.message : undefined;
    const raw = cause && error.message === "fetch failed" ? cause : error.message;
    return `could not load page: ${raw}`.slice(0, 200);
  }
  return `could not load page: ${String(error)}`.slice(0, 200);
}
