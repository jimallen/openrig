import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const token = "fixture-read-token";
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });

describe("uxth protects real daemon read routes", () => {
  it.each(["127.0.0.1", "100.64.0.9"])("gates queue, file reads and event streams from %s", async (address) => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { terminalBearerToken: token });
      for (const path of ["/api/queue/list", "/api/files/read?path=%2Fnot-present", "/api/events?since=latest"]) {
        const refused = await app.request(path, {}, peer(address));
        expect(refused.status, path).toBe(401);
        const allowed = await app.request(path, { headers: { authorization: `Bearer ${token}` } }, peer(address));
        expect(allowed.status, path).not.toBe(401);
        await allowed.body?.cancel();
      }
    } finally { db.close(); }
  });
});
