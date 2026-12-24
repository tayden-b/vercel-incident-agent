// Makes a mistake and takes it back, remembering what every file said before.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { breaks, outage, type Edit } from "./breaks.ts";

export const appDir = resolve(import.meta.dirname, "..");
const stateFile = join(import.meta.dirname, ".state.json");

type Changed = { path: string; before: string; after: string };
type State = { name: string; files: Changed[] };

function plan(dir: string, edits: Edit[]): Changed[] {
  const files = new Map<string, Changed>();
  for (const { file, find, replace } of edits) {
    const path = join(dir, file);
    const changed = files.get(path) ?? { path, before: readFileSync(path, "utf8"), after: "" };
    const current = changed.after || changed.before;
    if (current.split(find).length !== 2) {
      throw new Error(`${path} isn't as expected, so nothing was changed. Is it already edited?`);
    }
    changed.after = current.replace(find, () => replace);
    files.set(path, changed);
  }
  return [...files.values()];
}

// `shopDir` is the shop to change. The payment company always stays in this folder.
export function applyBreak(name: string, shopDir = appDir): string[] {
  if (!Object.hasOwn(breaks, name)) {
    throw new Error(`Unknown mistake "${name}". Choose one of: ${Object.keys(breaks).join(", ")}`);
  }
  if (existsSync(stateFile)) {
    const { name: current } = JSON.parse(readFileSync(stateFile, "utf8")) as State;
    throw new Error(`"${current}" is still in place. Run \`npm run unbreak\` first.`);
  }
  const { shop, paymentsDown } = breaks[name]!;
  // Work out every change before writing any.
  const files = [...plan(shopDir, shop), ...plan(appDir, paymentsDown ? [outage] : [])];
  writeFileSync(stateFile, JSON.stringify({ name, files } satisfies State, null, 2));
  for (const file of files) writeFileSync(file.path, file.after);
  return files.map((file) => file.path);
}

// Returns the mistake that was undone, or nothing if there wasn't one.
export function undoBreak(force = false): string | undefined {
  if (!existsSync(stateFile)) return;
  const { name, files } = JSON.parse(readFileSync(stateFile, "utf8")) as State;
  const edited = files.filter((f) => ![f.before, f.after].includes(readFileSync(f.path, "utf8")));
  if (edited.length && !force) {
    const list = edited.map((f) => f.path).join(", ");
    throw new Error(`Changed since the mistake was made: ${list}. \`npm run unbreak -- --force\` overwrites it.`);
  }
  for (const file of files) writeFileSync(file.path, file.before);
  rmSync(stateFile);
  return name;
}
