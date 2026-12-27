// The investigating Claude's only way out: this forwards its questions to the
// model and adds the login on the way, so the token never goes inside the
// barrier. Anything that would have Anthropic fetch from the internet for it
// (web search, web fetch, pictures by address, outside tools) is taken out or
// refused, because this repo's answers are public on GitHub.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

const PATHS = ["/v1/messages", "/v1/messages/count_tokens"];
// Headers that describe this one connection, not the request.
const HOP = ["host", "connection", "content-length", "content-encoding", "transfer-encoding", "accept-encoding", "authorization", "x-api-key", "proxy-authorization"];

export type Gateway = { url: string; port: number; close: () => void };

export function startGateway(token: string, upstream = "https://api.anthropic.com"): Promise<Gateway> {
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? "/", "http://gateway");
      // A full address here means it's being used as an ordinary proxy.
      if (request.method !== "POST" || !request.url?.startsWith("/") || !PATHS.includes(path.pathname)) {
        response.writeHead(403).end();
        return;
      }
      const body = plain(JSON.parse(await read(request)));
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (!HOP.includes(name) && typeof value === "string") headers.set(name, value);
      }
      headers.set("authorization", `Bearer ${token}`);
      headers.set("accept-encoding", "identity");
      const answer = await fetch(upstream + path.pathname + path.search, {
        method: "POST", headers, body: JSON.stringify(body), redirect: "error",
      });
      response.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => !HOP.includes(name))));
      if (!answer.body) response.end();
      else Readable.fromWeb(answer.body).on("error", () => response.destroy()).pipe(response);
    } catch {
      if (!response.headersSent) response.writeHead(403);
      response.end();
    }
  });
  server.on("connect", (_request, socket) => {
    socket.on("error", () => {}); // it hung up first, as npm does when it's stopped
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.unref();
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => {
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

// A question with only the tools that run inside the barrier.
export function plain(body: Record<string, unknown>): Record<string, unknown> {
  const { mcp_servers: _servers, container: _container, ...rest } = body;
  if (Array.isArray(rest.tools)) {
    rest.tools = rest.tools.filter((tool) => tool?.type === undefined || tool.type === "custom");
  }
  if (fetches(rest.messages) || fetches(rest.system)) throw new Error("It asks Anthropic to fetch an address.");
  return rest;
}

// Looks for a picture or document given as an address rather than as its contents.
function fetches(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(fetches);
  if (typeof value !== "object" || value === null) return false;
  const { type, source, input } = value as { type?: unknown; source?: { type?: unknown }; input?: unknown };
  if ((type === "image" || type === "document") && source?.type === "url") return true;
  // What a tool was called with is only data.
  return Object.values(value).some((inner) => inner !== input && fetches(inner));
}

async function read(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) throw new Error("Too big.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
