// Run after changing the practice shop: node site/scripts/build-scenarios.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildScenarios } from "./scenarios.ts";

writeFileSync(join(import.meta.dirname, "../lib/scenarios.json"), `${JSON.stringify(buildScenarios(), null, 2)}\n`);
