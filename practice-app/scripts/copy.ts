// Copies the shop without the answers, the break scripts or the payment company,
// so an investigator working in the copy can't read any of them.
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { appDir } from "./apply.ts";

const leftOut = new Set([
  "ANSWERS.md", "README.md", "scripts", "payments-service",
  "node_modules", ".next", ".vercel", "next-env.d.ts", "tsconfig.tsbuildinfo",
]);
const privateScripts = ["payments", "break", "unbreak", "try-breaks", "copy-shop"];

export function copyShop(to: string): void {
  if (existsSync(to) && readdirSync(to).length) throw new Error(`${to} isn't empty`);
  cpSync(appDir, to, { recursive: true, filter: (from) => !leftOut.has(relative(appDir, from)) });
  const file = join(to, "package.json");
  const json = JSON.parse(readFileSync(file, "utf8"));
  for (const name of privateScripts) delete json.scripts[name];
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}
