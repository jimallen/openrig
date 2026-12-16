import { describe, it, expect, vi } from "vitest";
import { createServer } from "node:http";
import { DaemonClient } from "../src/daemon-client.js";

describe("activity stream response ownership", () => {
  for (const [status, contentType] of [[401, "text/event-stream"], [200, "application/json"]] as const) {
    it(`closes a rejected HTTP ${String(status)} ${contentType} body`, async () => {
      let closed = false;
      const server = createServer((_req, res) => {
        res.writeHead(status, { "content-type": contentType });
        res.write("response remains open");
        res.on("close", () => { closed = true; });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      const client = new DaemonClient({ baseUrl: `http://127.0.0.1:${String(address.port)}` });
      try {
        expect(await client.openFleetEvents(null)).toBeNull();
        await vi.waitFor(() => { expect(closed).toBe(true); }, { timeout: 1_000 });
      } finally { server.closeAllConnections(); server.close(); }
    });
  }

  it("hands accepted SSE body ownership to the subscriber", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { headers: { "content-type": "text/event-stream" } });
    const client = new DaemonClient({ fetchImpl: vi.fn<typeof fetch>(() => Promise.resolve(response)) });
    expect(await client.openFleetEvents(null)).toBe(response);
    expect(cancel).not.toHaveBeenCalled();
    if (!response.body) throw new Error("expected response body");
    await response.body.cancel();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("still disables an unavailable leg when body cancellation rejects", async () => {
    const cancel = vi.fn(() => Promise.reject(new Error("already closed")));
    const response = new Response(new ReadableStream({ cancel }), { status: 503, headers: { "content-type": "text/event-stream" } });
    const client = new DaemonClient({ fetchImpl: vi.fn<typeof fetch>(() => Promise.resolve(response)) });
    expect(await client.openFleetEvents(null)).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports unavailable while underlying response cancellation is still pending", async () => {
    let finish!: () => void;
    const pending: Promise<void> = new Promise(resolve => { finish = resolve; });
    const cancel = vi.fn(() => pending);
    const response = new Response(new ReadableStream({ cancel }), { status: 503 });
    const client = new DaemonClient({ fetchImpl: vi.fn<typeof fetch>(() => Promise.resolve(response)) });
    try {
      const result = await Promise.race([client.openFleetEvents(null), new Promise(resolve => setTimeout(() => { resolve("pending"); }, 100))]);
      expect(result).toBeNull();
      expect(cancel).toHaveBeenCalledOnce();
    } finally { finish(); }
  });

});
