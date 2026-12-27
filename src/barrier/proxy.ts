// The one door out of the sandbox: a proxy on this Mac that only connects to
// the hosts it's given. Vercel, GitHub and everything else are refused.
import { createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";

export type Proxy = { url: string; port: number; close: () => void };

export function startProxy(hosts: string[]): Promise<Proxy> {
  const open = new Set<Socket>();
  // Plain (unencrypted) requests are always refused.
  const server = createServer((_request, response) => response.writeHead(403).end());
  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  server.on("connect", (request, client: Socket, head: Buffer) => {
    client.on("error", () => {});
    const [host = "", port] = (request.url ?? "").split(":");
    if (port !== "443" || !hosts.includes(host.toLowerCase())) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const target = connect(443, host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      target.write(head);
      client.pipe(target).pipe(client);
    });
    target.on("error", () => client.destroy());
    client.on("close", () => target.destroy());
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
          for (const socket of open) socket.destroy();
        },
      });
    });
  });
}
