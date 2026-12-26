// The problems a visitor can try: the practice shop with one mistake made, plus
// invented logs. The shop's files come from the same copy an investigator gets,
// so the answers and break scripts aren't in them.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { breaks } from "../../practice-app/scripts/breaks.ts";
import { copyShop } from "../../practice-app/scripts/copy.ts";

type Change = { message: string; diff: string };

const outage = 'Checkout failed: Payment service answered 503: {"error":"Payments are temporarily unavailable"}';

const stories: { id: string; mistake: string; title: string; symptom: string; logs: string[]; message?: string }[] = [
  {
    id: "env", mistake: "env", title: "Checkout fails after a release",
    symptom: "Checkout started failing just after a new release. The release before it was fine.",
    logs: ["error POST /api/checkout 500 Checkout failed: Missing setting PAYMENT_SERVICE_URL"],
    message: "Tidy up setting names",
  },
  {
    id: "build", mistake: "build", title: "A release doesn't build",
    symptom: "The newest release failed to build. Visitors still get the one before it.",
    logs: ["Type error: Property 'salePriceCents' does not exist on type 'Product'.", "Error: Command \"next build\" exited with 1"],
    message: "Show sale prices on the product page",
  },
  {
    id: "slow-leak", mistake: "slow-leak", title: "Search keeps getting slower",
    symptom: "Search was fine after the last release and has been getting slower ever since.",
    logs: [
      "error GET /api/search 200 Search is slow: took 118ms (limit 100ms)",
      "error GET /api/search 200 Search is slow: took 342ms (limit 100ms)",
      "error GET /api/search 200 Search is slow: took 910ms (limit 100ms)",
    ],
    message: "Show new products in search straight away",
  },
  {
    id: "payments-down", mistake: "payments-down", title: "Checkout fails, and nobody released anything",
    symptom: "Checkout started failing. There has been no release for days.",
    logs: [`error POST /api/checkout 502 ${outage}`],
  },
  {
    id: "coincidence", mistake: "coincidence", title: "Checkout fails just after a checkout change",
    symptom: "Checkout started failing just after a release that changed checkout.",
    logs: [`error POST /api/checkout 502 ${outage}`],
    message: "Name the total before charging it",
  },
];

export function buildScenarios() {
  const folder = mkdtempSync(join(tmpdir(), "site-shop-"));
  try {
    copyShop(folder);
    const shop = Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(folder, join(entry.parentPath, entry.name)))
      .filter((file) => /^(app|lib)\/|^\.env\.example$/.test(file) && !file.endsWith(".test.ts"))
      .sort()
      .map((file) => [file, readFileSync(join(folder, file), "utf8")]));

    return stories.map(({ id, mistake, title, symptom, logs, message }) => {
      const files: Record<string, string> = { ...shop };
      const changes: Change[] = [];
      for (const { file, find, replace } of breaks[mistake]!.shop) {
        if (files[file]?.split(find).length !== 2) throw new Error(`${file} isn't as the ${mistake} mistake expects.`);
        files[file] = files[file].replace(find, () => replace);
        changes.push({ message: message!, diff: diff(file, find, replace) });
      }
      return { id, title, symptom, logs, changes, files };
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function diff(file: string, before: string, after: string): string {
  const mark = (sign: string, text: string) => text.trimEnd().split("\n").map((line) => sign + line).join("\n");
  return `${file}\n${mark("-", before)}\n${mark("+", after)}`;
}
