// Where the page keeps things. Functions remember nothing between requests, so
// it's a Redis database from Vercel's Marketplace, spoken to with plain fetch.

export type Storage = {
  get(key: string): Promise<string | undefined>;
  // With onlyIfNew, an existing value is left alone.
  set(key: string, value: string, options?: { onlyIfNew?: boolean; seconds?: number }): Promise<void>;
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
    async get(key) {
      const value = await command(["GET", key]);
      return typeof value === "string" ? value : undefined;
    },
    async set(key, value, options = {}) {
      await command([
        "SET", key, value,
        ...(options.onlyIfNew ? ["NX"] : []),
        ...(options.seconds ? ["EX", options.seconds] : []),
      ]);
    },
  };
}
