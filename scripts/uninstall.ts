// Removes the background service: node scripts/uninstall.ts
import { uninstall } from "./service.ts";

try {
  console.log(uninstall());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
