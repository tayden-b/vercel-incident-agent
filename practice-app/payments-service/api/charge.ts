// The version that runs on Vercel, as its own project. The status is fixed at deploy time.
import status from "../status.json" with { type: "json" };
import { charge } from "../charge.js";

export function POST() {
  return charge(status.up);
}
