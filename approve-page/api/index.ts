// The function Vercel runs. Everything it does is in ../lib.
import { createHandler } from "../lib/handler.ts";
import { redisStorage } from "../lib/storage.ts";

export default {
  async fetch(request: Request): Promise<Response> {
    // The names Vercel's Marketplace sets when you add Upstash Redis.
    const { KV_REST_API_URL: url, KV_REST_API_TOKEN: token } = process.env;
    if (!url || !token) return new Response("Add a Redis database to this project first.", { status: 503 });
    const handle = createHandler({
      storage: redisStorage(url, token),
      productionHost: process.env.VERCEL_PROJECT_PRODUCTION_URL,
    });
    return handle(request);
  },
};
