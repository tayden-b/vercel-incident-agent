// `npm start`: reads the settings, joins the real parts to the loop and runs a
// round every two minutes.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runChecks } from "./checks.ts";
import { readConfig } from "./config.ts";
import { APPROVE_PAGE_BYPASS, fromKeychain } from "./keychain.ts";
import { createInvestigator } from "./investigate/index.ts";
import { tick, type Deps } from "./loop.ts";
import { createPhone } from "./phone/index.ts";
import { Store } from "./store.ts";
import { createMessenger, createWords } from "./tell/index.ts";
import { createVercel } from "./vercel/index.ts";
import { createPageCheck, createWatch, runCommand, type RunCommand } from "./watch/index.ts";

export const ROUND_MS = 2 * 60_000;

export type Options = {
  configFile?: string;
  dataDir?: string;
  stop?: AbortSignal;
  log?: (line: string) => void;
  // Stand-ins for tests. Anything left out is the real one.
  parts?: Partial<Pick<Deps, "vercel" | "investigator" | "messenger" | "pages" | "watch" | "runChecks">>;
  run?: RunCommand;               // the `vercel` command
  fetch?: typeof globalThis.fetch;
  secret?: (name: string) => string; // reads the Keychain
  sleep?: (ms: number) => Promise<void>;
};

// Runs rounds until told to stop.
export async function start(options: Options = {}): Promise<void> {
  const configFile = options.configFile ?? "incident.config.json";
  const config = readConfig(configFile);
  const dataDir = options.dataDir ?? "data";
  const log = options.log ?? ((line: string) => console.log(line));
  const unlock = lockOneCopy(dataDir);
  try {
    const store = new Store(dataDir);
    const deps = realParts(store);
    const phone = config.approvePage
      && createPhone({
        ...config.approvePage,
        bypassSecret: (options.secret ?? fromKeychain)(APPROVE_PAGE_BYPASS),
        store, dryRun: config.dryRun, log, fetch: options.fetch,
      });
    if (phone) {
      // Update the page before each text, so what it mentions is already there.
      const { messenger } = deps;
      deps.messenger = { send: async (text) => (await phone.sync(), messenger.send(text)) };
    }
    log(`Watching ${config.projects.map((p) => p.name).join(", ")}.`
      + (config.dryRun ? " Dry run: nothing on Vercel will change." : " Live: rollbacks and approved fixes are real."));

    const wait = options.sleep
      // Stopping cuts the wait short, which isn't an error.
      ?? ((ms: number) => delay(ms, undefined, { signal: options.stop }).catch(() => {}));
    while (!options.stop?.aborted) {
      const started = Date.now();
      await phone?.sync(); // pick up answers given on the phone
      try {
        await tick(deps);
      } catch (error) {
        // One bad round mustn't end the watching.
        console.error(`The round failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await phone?.sync(); // show what the round changed
      if (options.stop?.aborted) break;
      await wait(Math.max(0, ROUND_MS - (Date.now() - started)));
    }
  } finally {
    unlock();
  }

  function realParts(store: Store): Deps {
    const { parts = {}, run, sleep } = options;
    const { dryRun } = config;
    const vercel = parts.vercel ?? createVercel({ store, run, dryRun, log });
    // Getting past Vercel's login adds a key to the project's settings, which a
    // dry run mustn't do.
    const pages = parts.pages
      ?? createPageCheck({ fetch: options.fetch, run: dryRun ? undefined : run ?? runCommand });
    return {
      projects: config.projects,
      store,
      vercel,
      pages,
      investigator: parts.investigator ?? createInvestigator(),
      messenger: parts.messenger ?? createMessenger({ configFile }),
      watch: parts.watch ?? createWatch({ vercel, pages, sleep }),
      runChecks: parts.runChecks ?? runChecks,
      words: createWords({ dryRun, approvePage: config.approvePage?.url }),
    };
  }
}

// Two copies would investigate, text and ship the same things twice. The lock
// is SQLite's, because macOS drops it by itself if we crash, so none is left over.
export function lockOneCopy(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "lock.db"));
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (!/locked/.test(String(error))) throw error;
    throw new Error("Another copy is already running.");
  }
  return () => db.close();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Found from this file, so it works whichever folder it's started from.
  const root = join(import.meta.dirname, "..");
  try {
    await start({
      configFile: join(root, "incident.config.json"),
      dataDir: resolve(root, process.env.INCIDENT_DATA_DIR ?? "data"),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
