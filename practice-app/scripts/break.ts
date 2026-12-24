// npm run break <name> [shop-folder]
import { resolve } from "node:path";
import { applyBreak } from "./apply.ts";

const [name = "", folder] = process.argv.slice(2);
try {
  const files = applyBreak(name, folder ? resolve(folder) : undefined);
  console.log(`Made the "${name}" mistake in:\n${files.map((f) => `  ${f}`).join("\n")}`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
