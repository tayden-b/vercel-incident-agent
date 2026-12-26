// The function Vercel runs. Everything it does is in ../lib.
import { createHandler } from "../lib/handler.ts";
import { liveFromEnv } from "../lib/settings.ts";

const handle = createHandler({ live: liveFromEnv(process.env) });

export default {
  fetch: (request: Request): Promise<Response> => handle(request),
};
