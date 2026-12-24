// npm run unbreak [-- --force]
import { undoBreak } from "./apply.ts";

try {
  const name = undoBreak(process.argv.includes("--force"));
  console.log(name ? `Undid "${name}".` : "Nothing to undo.");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
