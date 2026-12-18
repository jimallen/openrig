import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

// workspaces-06u5: reads need no token from a trusted peer, and an outside peer is refused before any read discloses anything.
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address, localAddress: "100.64.7.8" } }, outgoing: {} });

describe("daemon read routes", () => {
  it.each([["100.64.7.8", 200], ["100.64.0.9", 200], ["192.168.1.20", 403], ["127.0.0.1", 403]] as const)("checks queue, file reads and event streams from %s", async (address, expected) => {
    const db = createFullTestDb();
    const root = mkdtempSync(join(tmpdir(), "uxth-read-"));
    const file = join(root, "entry.txt");
    writeFileSync(file, "fixture content");
    try {
      const bus = new EventBus(new SqliteRigEventLog(db));
      const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const { app } = createTestApp(db, { appDeps: { queueRepo, filesAllowlist: [{ name: "work", canonicalPath: root }] } });
      for (const path of ["/api/queue/list", "/api/files/read?root=work&path=entry.txt", "/api/events?since=latest"]) {
        const res = await app.request(path, {}, peer(address));
        expect(res.status, path).toBe(expected);
        if (path.startsWith("/api/files/")) {
          const text = await res.text();
          expect(text.includes("fixture content"), path).toBe(expected === 200);
        } else await res.body?.cancel();
      }
    } finally { db.close(); unlinkSync(file); rmdirSync(root); }
  });
});
