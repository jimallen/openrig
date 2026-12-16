import http from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { NtfyNotificationAdapter } from "../src/adapters/notification-adapter-ntfy.js";
import { must } from "./helpers/must.js";

describe("ntfy native transport", () => {
  it("delivers a truncated long ASCII title through native fetch", async () => {
    const received: { title: string | undefined; body: string }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ title: req.headers["title"] as string | undefined, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200);
        res.end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a TCP listener");
      const adapter = new NtfyNotificationAdapter({ topicUrl: `http://127.0.0.1:${String(address.port)}/owned-topic` });
      const result = await adapter.send({ title: "a".repeat(500), body: "offline fixture" });
      expect(received, result.error).toHaveLength(1);
      expect(result).toMatchObject({ ok: true });
      expect(must(must(received[0]).title).length).toBeLessThanOrEqual(250);
      expect(must(received[0]).title).toMatch(/^a+\.\.\.$/);
      expect(must(received[0]).body).toBe("offline fixture");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error);
        else resolve();
      }));
    }
  });
});
