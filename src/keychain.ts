// Passwords and tokens live in the macOS Keychain, not in files. Nothing inside
// the barrier can reach it.
import { execFileSync } from "node:child_process";

export const CLAUDE_TOKEN = "incident-agent.CLAUDE_TOKEN";
export const APPROVE_PAGE_BYPASS = "incident-agent.APPROVE_PAGE_BYPASS";

export function fromKeychain(name: string): string {
  try {
    const value = execFileSync("/usr/bin/security", ["find-generic-password", "-s", name, "-w"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
    }).trim();
    if (value) return value;
  } catch {
    // Said below. The error itself isn't passed on.
  }
  throw new Error(`The Keychain has no "${name}". Add it with: security add-generic-password -U -a incident-agent -s ${name} -w`);
}
