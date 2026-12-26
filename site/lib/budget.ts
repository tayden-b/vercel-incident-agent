// The spending cap. The most a try could cost is set aside before the model is
// asked, and the difference is given back afterwards. So the total can't pass
// the cap, even with many visitors at once.
//
// Money is counted in millionths of a dollar, which keeps it in whole numbers.
import type { Storage } from "./storage.ts";

export type Limits = {
  capUsd: number;            // for each calendar month, UTC
  inputUsdPerMTok: number;   // the most we'll pay per million tokens, in and out
  outputUsdPerMTok: number;
  maxOutputTokens: number;
  triesPerHour: number;      // for one visitor, so one person can't use it all
};

// Tokens are never more numerous than bytes. The extra is for the wrapping a
// provider adds around the messages.
const WRAPPING_TOKENS = 1000;
const MONTH_SECONDS = 40 * 24 * 60 * 60;

export function worstCost(requestText: string, limits: Limits): number {
  const inputTokens = new TextEncoder().encode(requestText).length + WRAPPING_TOKENS;
  return Math.ceil(inputTokens * limits.inputUsdPerMTok + limits.maxOutputTokens * limits.outputUsdPerMTok);
}

// Returns a way to settle up, or nothing if there isn't room under the cap.
export async function reserve(
  storage: Storage, limits: Limits, amount: number, now: Date,
): Promise<((actualUsd: number | undefined) => Promise<void>) | undefined> {
  const key = `spent:${now.toISOString().slice(0, 7)}`;
  const add = (n: number) => storage.add(key, n, MONTH_SECONDS);

  if ((await add(amount)) > Math.floor(limits.capUsd * 1_000_000)) {
    await add(-amount);
    return undefined;
  }
  return async (actualUsd) => {
    // Not knowing the price means keeping the whole amount counted.
    if (actualUsd === undefined || !Number.isFinite(actualUsd) || actualUsd < 0) return;
    const change = Math.ceil(actualUsd * 1_000_000) - amount;
    if (change !== 0) await add(change);
  };
}
