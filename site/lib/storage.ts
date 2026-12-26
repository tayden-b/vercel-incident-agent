// Functions remember nothing between requests, so the money count lives in a
// Redis database from Vercel's Marketplace, spoken to with plain fetch.

export type Storage = {
  // Adds in one step, so two visitors at once can't both see room for one.
  // Returns the new total. The key is forgotten after `seconds`.
  add(key: string, amount: number, seconds: number): Promise<number>;
};

export function redisStorage(url: string, token: string, doFetch: typeof fetch = fetch): Storage {
  async function command(parts: (string | number)[]): Promise<unknown> {
    const response = await doFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(parts),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`The database said ${response.status}.`);
    return ((await response.json()) as { result: unknown }).result;
  }

  return {
    async add(key, amount, seconds) {
      const total = await command(["INCRBY", key, amount]);
      if (typeof total !== "number") throw new Error("The database didn't give a number.");
      await command(["EXPIRE", key, seconds]);
      return total;
    },
  };
}
