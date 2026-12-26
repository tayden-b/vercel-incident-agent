// Loads a page and reports whether it answered cleanly. Network errors and
// timeouts return a failed result rather than throwing.
import type { PageCheck } from "../types.ts";
import type { RunCommand } from "./vercel.ts";

export const DEFAULT_PAGE_TIMEOUT_MS = 10_000;

export type PageCheckOptions = {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  // Lets it past Vercel's login, with `vercel curl`. The first use adds a bypass
  // key to the project's settings, so leave this out of a dry run.
  run?: RunCommand;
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

      if (isVercelLogin(url, response)) {
        if (options.run) return loadPastLogin(options.run, url, timeoutMs);
        return { ok: false, status: response.status, detail: "behind Vercel's login" };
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

// The login page answers 200, so it would look like a page that loaded.
function isVercelLogin(url: string, response: Response): boolean {
  const asked = new URL(url).hostname;
  const landed = response.url ? new URL(response.url).hostname : asked;
  if (landed === "vercel.com" && asked !== "vercel.com") return true;
  return response.status === 401 && (response.headers.get("set-cookie") ?? "").includes("_vercel_sso_nonce");
}

async function loadPastLogin(run: RunCommand, url: string, timeoutMs: number) {
  const curl = ["--silent", "--location", "--max-time", String(Math.ceil(timeoutMs / 1000)), "--output", "/dev/null",
    "--write-out", "%{http_code} %{url_effective}"];
  try {
    // No --non-interactive here: `vercel curl` hands it on to curl, which refuses it.
    const result = await run("vercel", ["curl", url, "--yes", "--", ...curl], { timeoutMs: timeoutMs + 20_000 });
    const [, code, landed] = /(\d{3}) (https?:\/\/\S+)\s*$/.exec(result.stdout) ?? [];
    if (result.exitCode !== 0 || !code || !landed) {
      return { ok: false, status: 0, detail: `couldn't get past Vercel's login: ${result.stderr.trim().slice(0, 200)}` };
    }
    if (new URL(landed).hostname === "vercel.com") return { ok: false, status: Number(code), detail: "behind Vercel's login" };
    return { ok: /^2/.test(code), status: Number(code), detail: `HTTP ${code}` };
  } catch (error) {
    return { ok: false, status: 0, detail: formatLoadError(error, timeoutMs) };
  }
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
