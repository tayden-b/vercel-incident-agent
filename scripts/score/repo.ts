// A throwaway copy of the practice shop with a little Git history: the healthy
// shop, then the change that broke it. It holds no answers.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { breaks } from "../../practice-app/scripts/breaks.ts";
import { copyShop } from "../../practice-app/scripts/copy.ts";

export function git(repo: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env },
  });
}

export function makeRepo(folder: string, name: string, message: string): void {
  copyShop(folder);
  writeFileSync(join(folder, ".gitignore"), "node_modules/\n.next/\nnext-env.d.ts\n*.tsbuildinfo\n");
  git(folder, ["init", "--quiet", "-b", "main"]);
  // Kept in the repo's own settings, so the investigator's commits work too.
  git(folder, ["config", "user.name", "Shop"]);
  git(folder, ["config", "user.email", "shop@example.invalid"]);
  git(folder, ["config", "commit.gpgsign", "false"]);

  const commit = (text: string, at: Date) => {
    git(folder, ["add", "-A"]);
    git(folder, ["commit", "--quiet", "-m", text], {
      GIT_AUTHOR_DATE: at.toISOString(), GIT_COMMITTER_DATE: at.toISOString(),
    });
  };
  commit("The shop", new Date(Date.now() - 7 * 24 * 60 * 60_000));

  const edits = breaks[name]!.shop;
  for (const { file, find, replace } of edits) {
    const path = join(folder, file);
    const parts = readFileSync(path, "utf8").split(find);
    if (parts.length !== 2) throw new Error(`${file} isn't as expected. Is a mistake still in place? Run \`npm run unbreak\`.`);
    writeFileSync(path, parts.join(replace));
  }
  if (edits.length) commit(message, new Date(Date.now() - 2 * 60_000));
}
