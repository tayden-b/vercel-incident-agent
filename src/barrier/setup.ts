// Before an investigation: is T3 set up to start Claude behind the barrier?
// After it: did it really? Without both, the answer isn't used.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertBarrier } from "./sandbox.ts";

export const WRAPPER = join(import.meta.dirname, "..", "..", "scripts", "claude-barrier");
export const RECEIPT = "barrier-receipt";
export const PACKAGES = "packages"; // what npm downloaded, beside the copy

export type Barrier = {
  ready(t3Home?: string): string; // the T3 provider to use. Throws, saying what's missing
  held(folder: string): void;     // throws if Claude wasn't walled in
};

export const barrier: Barrier = {
  ready(t3Home) {
    assertBarrier();
    const home = t3Home ?? process.env.T3CODE_HOME ?? join(homedir(), ".t3");
    const file = join(home, "userdata", "settings.json");
    let providers: Record<string, { enabled?: boolean; config?: { binaryPath?: string } }> = {};
    try {
      providers = JSON.parse(readFileSync(file, "utf8")).providerInstances ?? {};
    } catch {
      // Said below.
    }
    // Found by what it runs, since T3 makes up the id.
    const wrapper = realpathSync(WRAPPER);
    for (const [id, { enabled, config }] of Object.entries(providers)) {
      const binary = config?.binaryPath;
      if (enabled !== false && binary && existsSync(binary) && realpathSync(binary) === wrapper) return id;
    }
    throw new Error(
      `The barrier isn't set up, so Claude wasn't started. In T3 Code's settings, add a Claude provider with the binary path ${wrapper}. See the README.`,
    );
  },
  held(folder) {
    if (!existsSync(join(folder, RECEIPT))) {
      throw new Error("T3 Code didn't start Claude behind the barrier, so its answer isn't used.");
    }
  },
};
