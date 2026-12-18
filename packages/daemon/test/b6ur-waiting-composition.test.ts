import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { recoveryOwnerFromFacts } from "../src/domain/queue-owner.js";
import { nodeId } from "../src/domain/node-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteQueuePorts, composeQueueRepositoryFromPorts } from "../src/adapters/sqlite-queue-ports.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";

describe("b6ur recovery owner boundary", () => {
  it("resolves only a bound node with an existing parent session", () => {
    expect(recoveryOwnerFromFacts(null, "lead@rig")).toBeNull();
    expect(recoveryOwnerFromFacts(nodeId("worker"), null)).toBeNull();
    expect(recoveryOwnerFromFacts(nodeId("worker"), "lead@rig")).toBe("lead@rig");
  });
  it("keeps the edges/sessions SELECT in the SQLite adapter", () => {
    const domain = readFileSync(new URL("../src/domain/queue-owner.ts", import.meta.url), "utf8");
    const adapter = readFileSync(new URL("../src/adapters/sqlite-waiting-recovery-owner.ts", import.meta.url), "utf8");
    expect(domain).not.toContain("SELECT s.session_name AS parentSession");
    expect(adapter).toContain("SELECT s.session_name AS parentSession");
  });
});

describe("b6ur waiting-view composition", () => {
  it("uses the injected recovery-owner answer", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const recoveryOwner = vi.fn(() => "injected-lead@r");
      const fakeRecoveryOwner = { resolve: recoveryOwner };
      bindSqliteConnection(fakeRecoveryOwner, db);
      const ports = { ...sqliteQueuePorts(db), recoveryOwner: fakeRecoveryOwner };
      const repo = composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const item = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
      const view = repo.waitingView(item.qitemId);
      expect(recoveryOwner).toHaveBeenCalledWith("worker@r");
      expect(view?.nextBackstop.owner).toBe("injected-lead@r");
    } finally { db.close(); }
  });
  it("asks its supplied watchdog port for the armed timer", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const ports = sqliteQueuePorts(db);
      const timer = vi.spyOn(ports.watchdogJobs, "getById").mockReturnValue(null);
      vi.spyOn(ports.wakes, "armedWakeRefsOf").mockReturnValue(["b6ur-timer"]);
      const repo = composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const item = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
      db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = ?").run(item.qitemId);
      repo.waitingView(item.qitemId);
      expect(timer).toHaveBeenCalledWith("b6ur-timer");
    } finally { db.close(); }
  });
});
