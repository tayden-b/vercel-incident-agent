// Copies the shop without the answers, the break scripts or the payment company,
// so an investigator working in the copy can't read any of them.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appDir } from "./apply.ts";

const leftOut = new Set(["ANSWERS.md", "README.md", "scripts", "payments-service"]);
const privateScripts = ["payments", "break", "unbreak", "try-breaks", "copy-shop"];

export function copyShop(to: string): void {
  if (existsSync(to) && readdirSync(to).length) throw new Error(`${to} isn't empty`);
  // Only files Git tracks, so local settings such as .env.local never go along.
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: appDir, encoding: "utf8" });
  for (const file of tracked.split("\0").filter(Boolean)) {
    if (!leftOut.has(file.split("/")[0]!)) cpSync(join(appDir, file), join(to, file));
  }
  const file = join(to, "package.json");
  const json = JSON.parse(readFileSync(file, "utf8"));
  for (const name of privateScripts) delete json.scripts[name];
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}
