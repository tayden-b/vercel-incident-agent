import { search } from "../../../lib/search.ts";

const slowAfterMs = 100;

export function GET(request: Request) {
  const query = new URL(request.url).searchParams.get("q") ?? "";
  const started = performance.now();
  const results = search(query);
  const tookMs = Math.round(performance.now() - started);

  if (tookMs > slowAfterMs) console.error(`Search is slow: took ${tookMs}ms (limit ${slowAfterMs}ms)`);
  return Response.json({ results, tookMs });
}
