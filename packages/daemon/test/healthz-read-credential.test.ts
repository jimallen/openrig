import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });

describe("uxth health response", () => {
  it("reveals only status to tokenless listeners, and full health to held tokens", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { terminalBearerToken: "terminal-token", missionControlBearerToken: "operator-token" });
      for (const address of ["127.0.0.1", "100.64.0.9"]) {
        for (const authorization of [undefined, "Bearer wrong"]) {
          const headers: Record<string, string> = authorization ? { authorization } : {};
          const response = await app.request("/healthz", { headers }, peer(address));
          expect(await response.json()).toEqual({ status: "ok" });
        }
        for (const token of ["terminal-token", "operator-token"]) {
          const response = await app.request("/healthz", { headers: { authorization: `Bearer ${token}` } }, peer(address));
          expect(await response.json()).toMatchObject({ status: "ok", pid: process.pid });
        }
      }
      expect(await (await app.request("/healthz")).json()).toMatchObject({ pid: process.pid });
    } finally { db.close(); }
  });
});
