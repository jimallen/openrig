// workspaces-06u5 (was uxth): the enriched health body goes to every trusted peer with no token; an outside peer is refused before
// /healthz answers at all, so it learns nothing, not even the status.
import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const peer = (remoteAddress: string, localAddress = "100.64.7.8") => ({ incoming: { socket: { remoteAddress, localAddress } }, outgoing: {} });

describe("health response by peer", () => {
  it("a trusted peer gets the full body with no token; an outside one gets 403 and no status", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      for (const from of [peer("100.64.7.8"), peer("100.64.0.9"), peer("127.0.0.1", "127.0.0.1")]) {
        expect(await (await app.request("/healthz", {}, from)).json()).toMatchObject({ status: "ok", pid: process.pid });
      }
      const outside = await app.request("/healthz", { headers: { authorization: "Bearer anything" } }, peer("192.168.1.20"));
      expect(outside.status).toBe(403);
      expect(await outside.json()).not.toHaveProperty("status");
      expect(await (await app.request("/healthz")).json()).toMatchObject({ pid: process.pid });
    } finally { db.close(); }
  });
});
