// Asks a model through OpenRouter. Tests use a fake in its place.

export type ModelRequest = {
  system: string;
  prompt: string;
  schema: object;
  maxOutputTokens: number;
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
};

// costUsd is left out when the price isn't known.
export type ModelReply = { text: string; costUsd?: number };
export type Model = (request: ModelRequest) => Promise<ModelReply>;

// The request was turned away before any model ran, so it cost nothing.
export class NotCharged extends Error {}
const TURNED_AWAY = [400, 401, 402, 403, 404, 429, 503];

export function openRouter(key: string, model: string, doFetch: typeof fetch = fetch): Model {
  return async (request) => {
    const response = await doFetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.prompt },
        ],
        max_tokens: request.maxOutputTokens,
        response_format: {
          type: "json_schema",
          json_schema: { name: "diagnosis", strict: true, schema: request.schema },
        },
        // Only providers that obey the limits above and don't cost more than we
        // counted on. That's what makes the worst case in budget.ts true.
        provider: {
          require_parameters: true,
          max_price: { prompt: request.inputUsdPerMTok, completion: request.outputUsdPerMTok, request: 0 },
        },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (TURNED_AWAY.includes(response.status)) throw new NotCharged(`OpenRouter said ${response.status}.`);
    if (!response.ok) throw new Error(`OpenRouter said ${response.status}.`);
    const body = (await response.json()) as {
      choices?: { message?: { content?: unknown } }[];
      usage?: { cost?: unknown };
    };
    const text = body.choices?.[0]?.message?.content;
    const cost = body.usage?.cost;
    return { text: typeof text === "string" ? text : "", costUsd: typeof cost === "number" ? cost : undefined };
  };
}
