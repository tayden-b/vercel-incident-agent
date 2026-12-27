// Replaces the site's replays with real incidents from data/:
//   node site/scripts/export-replays.ts <project> <incident-id>...
// Read the result before you deploy it, and don't commit it: this repo is public.
import { writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { readConfig } from "../../src/config.ts";
import { APPROVE_PAGE_BYPASS, fromKeychain } from "../../src/keychain.ts";
import { Store } from "../../src/store.ts";
import { toReplay, type Private } from "./replays.ts";

const [name, ...ids] = process.argv.slice(2);
const config = readConfig();
const project = config.projects.find((p) => p.name === name);
if (!project || ids.length === 0) {
  console.error("Say which: node site/scripts/export-replays.ts <practice project> <incident-id>...");
  process.exit(1);
}

const known: Private[] = [
  { value: project.path, instead: "[folder]" },
  { value: project.vercelProject, instead: "practice-shop" },
  { value: project.name, instead: "practice-shop" },
  { value: new URL(project.url).host, instead: "shop.example" },
  { value: userInfo().username, instead: "[user]" },
  { value: config.phoneNumber ?? "", instead: "[phone]" },
  { value: config.approvePage?.url ?? "", instead: "[address]" },
  { value: config.approvePage ? fromKeychain(APPROVE_PAGE_BYPASS) : "", instead: "[secret]" },
];

const store = new Store();
const replays = ids.map((id, index) => {
  const incident = store.get(id);
  if (!incident) throw new Error(`There's no incident called ${id}.`);
  // Only the practice shop's incidents are for showing.
  if (incident.project !== project.name) throw new Error(`${id} isn't from ${project.name}.`);
  return toReplay(incident, `run-${index + 1}`, known);
});

const file = join(import.meta.dirname, "../lib/replays.json");
writeFileSync(file, `${JSON.stringify(replays, null, 2)}\n`);
console.log(`Wrote ${replays.length} replays to ${file}. Read it before you deploy.`);
