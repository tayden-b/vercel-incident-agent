// Before an investigation: is T3 set up to start Claude behind the barrier?
// After it: did it really? Without both, the answer isn't used.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertBarrier } from "./sandbox.ts";

export const PROVIDER = "claudeBarrier";   // the name of the provider in T3 Code
export const WRAPPER = join(import.meta.dirname, "..", "..", "scripts", "claude-barrier");
export const TOKEN_FILE = join(homedir(), ".config", "incident-agent", "claude-token");
export const RECEIPT = "barrier-receipt";

export type Barrier = {
  ready(provider: string, t3Home?: string): void; // throws, saying what's missing
  held(folder: string): void;                     // throws if Claude wasn't walled in
};

export const barrier: Barrier = {
  ready(provider, t3Home) {
    assertBarrier();
    const home = t3Home ?? process.env.T3CODE_HOME ?? join(homedir(), ".t3");
    const file = join(home, "userdata", "settings.json");
    let instance: { driver?: string; config?: { binaryPath?: string } } | undefined;
    try {
      instance = JSON.parse(readFileSync(file, "utf8")).providerInstances?.[provider];
    } catch {
      // Said below.
    }
    const binary = instance?.config?.binaryPath;
    if (!binary || !existsSync(binary) || realpathSync(binary) !== realpathSync(WRAPPER)) {
      throw new Error(
        `The barrier isn't set up, so Claude wasn't started. In T3 Code, add a Claude provider with the id "${provider}" `
        + `and the binary path ${realpathSync(WRAPPER)}. See the README.`,
      );
    }
  },
  held(folder) {
    if (!existsSync(join(folder, RECEIPT))) {
      throw new Error("T3 Code didn't start Claude behind the barrier, so its answer isn't used.");
    }
  },
};
