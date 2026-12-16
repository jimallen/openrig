import { createConnection, createServer, type Socket } from "node:net";

/** Private test proxy: forward HC RPC except a selected terminal.send, which stays held until released or its client closes. */
export async function startHcSendBarrier(path: string, upstreamPath: string): Promise<{
  arm(marker: string): void;
  held(): boolean;
  release(): void;
  close(): Promise<void>;
}> {
  const sockets: Set<Socket> = new Set();
  let marker: string | null = null;
  let held: { upstream: Socket; line: Buffer } | null = null;
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => { sockets.delete(socket); });
    socket.on("error", () => { socket.destroy(); });
  };
  const server = createServer(client => {
    const upstream = createConnection(upstreamPath);
    track(client); track(upstream);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    upstream.pipe(client);
    let buffer: Buffer = Buffer.alloc(0);
    let framed = false;
    client.on("data", (chunk: Buffer) => {
      if (framed) { upstream.write(chunk); return; }
      buffer = Buffer.concat([buffer, chunk]);
      for (let end = buffer.indexOf(10); end >= 0; end = buffer.indexOf(10)) {
        const line = buffer.subarray(0, end + 1);
        buffer = buffer.subarray(end + 1);
        let match = false;
        try {
          const request: unknown = JSON.parse(line.toString("utf8"));
          if (request && typeof request === "object" && "method" in request && request.method === "hello" && "params" in request) {
            const params = request.params;
            framed = !!params && typeof params === "object" && "framed" in params && params.framed === true;
          }
          if (request && typeof request === "object" && "method" in request && request.method === "terminal.send" && "params" in request) {
            const params = request.params;
            match = !!marker && !!params && typeof params === "object" && "text" in params && typeof params.text === "string" && params.text.includes(marker);
          }
        } catch { /* Non-JSON frames pass through unchanged. */ }
        if (match) held = { upstream, line };
        else upstream.write(line);
        if (framed) { if (buffer.length > 0) upstream.write(buffer); buffer = Buffer.alloc(0); break; }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  return {
    arm: (value) => { if (held) throw new Error("a send is already held"); marker = value; },
    held: () => held !== null,
    release: () => { if (!held) throw new Error("no send is held"); const send = held; held = null; marker = null; send.upstream.write(send.line); },
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); })); },
  };
}
