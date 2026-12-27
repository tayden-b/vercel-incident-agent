// A stand-in investigator that already knows the answers, to try the scoring
// itself without Claude. Its results are never published.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Investigator } from "../../src/types.ts";
import type { Mistake } from "./mistakes.ts";
import { git } from "./repo.ts";

export function rehearsalInvestigator(mistake: Mistake): Investigator {
  return {
    async investigate(project) {
      const cause = `Rehearsal answer for ${mistake.name}.`;
      const evidence = [{ source: "rehearsal", detail: "Nothing was investigated." }];
      if (mistake.right === "needs_person") return { cause, evidence, outcome: "needs_person", forPerson: "Nothing." };

      const folder = mkdtempSync(join(tmpdir(), "incident-rehearsal-"));
      const branch = `fix/rehearsal-${Date.now()}`;
      try {
        git(project.path, ["worktree", "add", "--quiet", "-b", branch, folder, "main"]);
        git(folder, ["revert", "--no-edit", "HEAD"]);
      } finally {
        git(project.path, ["worktree", "remove", "--force", folder]);
        rmSync(folder, { recursive: true, force: true });
      }
      return { cause, evidence, outcome: "fixed", branch, changes: "Undoes the last change." };
    },
  };
}
