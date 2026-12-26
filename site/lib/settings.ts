// The live investigation is off unless every one of these is set. With none of
// them the site still works: it shows the replays.
import type { Limits } from "./budget.ts";
import { openRouter, type Model } from "./model.ts";
import { redisStorage, type Storage } from "./storage.ts";

export type Live = { model: Model; storage: Storage; limits: Limits };

export function liveFromEnv(env: Record<string, string | undefined>, doFetch: typeof fetch = fetch): Live | undefined {
  const { OPENROUTER_API_KEY: key, LIVE_MODEL: name, KV_REST_API_URL: url, KV_REST_API_TOKEN: token } = env;
  const capUsd = positive(env.LIVE_CAP_USD);
  const inputUsdPerMTok = positive(env.LIVE_INPUT_USD_PER_MTOK);
  const outputUsdPerMTok = positive(env.LIVE_OUTPUT_USD_PER_MTOK);
  if (!key || !name || !url || !token || !capUsd || !inputUsdPerMTok || !outputUsdPerMTok) return undefined;
  const limits: Limits = { capUsd, inputUsdPerMTok, outputUsdPerMTok, maxOutputTokens: 2000, triesPerHour: 3 };
  return { model: openRouter(key, name, doFetch), storage: redisStorage(url, token, doFetch), limits };
}

function positive(value: string | undefined): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}
