// Installs the background service: node scripts/install.ts
import { install } from "./service.ts";

try {
  console.log(await install());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
