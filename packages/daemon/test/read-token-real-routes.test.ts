import { describe, expect, it } from "vitest";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

const token = "fixture-read-token";
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });

describe("daemon read routes", () => {
  it.each([["127.0.0.1", 200], ["100.64.0.9", 401]] as const)("checks queue, file reads and event streams from %s", async (address, expected) => {
    const db = createFullTestDb();
    const root = mkdtempSync(join(tmpdir(), "uxth-read-"));
    const file = join(root, "entry.txt");
    writeFileSync(file, "fixture content");
    try {
      const bus = new EventBus(db, new SqliteRigEventLog(db));
      const queueRepo = new QueueRepository(db, bus, sqliteQueuePorts(db));
      const { app } = createTestApp(db, { terminalBearerToken: token, appDeps: { queueRepo, filesAllowlist: [{ name: "work", canonicalPath: root }] } });
      for (const path of ["/api/queue/list", "/api/files/read?root=work&path=entry.txt", "/api/events?since=latest"]) {
        const withoutToken = await app.request(path, {}, peer(address));
        expect(withoutToken.status, path).toBe(expected);
        await withoutToken.body?.cancel();
        const allowed = await app.request(path, { headers: { authorization: `Bearer ${token}` } }, peer(address));
        expect(allowed.status, path).toBe(200);
        if (path.startsWith("/api/files/")) expect(await allowed.text()).toContain("fixture content");
        else await allowed.body?.cancel();
      }
    } finally { db.close(); unlinkSync(file); rmdirSync(root); }
  });
});
