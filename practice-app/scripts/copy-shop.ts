// npm run copy-shop <new-folder>
import { resolve } from "node:path";
import { copyShop } from "./copy.ts";

const [folder] = process.argv.slice(2);
if (!folder) {
  console.error("Say where: npm run copy-shop <new-folder>");
  process.exitCode = 1;
} else {
  copyShop(resolve(folder));
  console.log(`Copied the shop to ${resolve(folder)}`);
}
