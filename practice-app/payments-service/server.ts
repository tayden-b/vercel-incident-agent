// The version that runs on this Mac. It reads the status on every request.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { charge } from "./charge.js";

const port = Number(process.env.PORT ?? 4010);

createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/api/charge") {
    response.writeHead(404).end();
    return;
  }
  const status = JSON.parse(readFileSync(new URL("./status.json", import.meta.url), "utf8"));
  const answer = charge(status.up);
  response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
}).listen(port, "127.0.0.1", () => console.log(`Pretend payment service on port ${port}`));
