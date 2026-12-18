import { clockFromDate } from "./helpers/clock-from-date.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { describe, it, expect } from "vitest";
import { ulid } from "ulid";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";

import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

// Exercise the real adapter classifier over a delayed, inert tmux reply.
// Send deliberately omits the optional delivery guard to test the shared writer too.
describe.each(["capture", "send"] as const)("%s absence observation", verb => {
  it.each(["same-pane successor", "different-pane successor", "binding changed", "current occupant"])(
    "does not reassign evidence across %s",
    async change => {
      const db = createFullTestDb();
      try {
        const start = Date.parse("2026-07-02T12:00:00.000Z");
        const oldId = ulid(start), newId = ulid(start + 200);
        const name = "dev-impl@test-rig";
        db.prepare("INSERT INTO rigs(id,name) VALUES('r','test-rig')").run();
        db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES('n','r','dev.impl','claude-code')").run();
        const insert = db.prepare("INSERT INTO sessions(id,node_id,session_name,status,startup_status,created_at) VALUES(?,'n',?,'running','ready','2026-07-02 12:00:00')");
        insert.run(oldId, name);
        db.prepare("INSERT INTO bindings(id,node_id,attachment_type,tmux_session,tmux_pane) VALUES('b','n','tmux',?,'%1')").run(name);
        let release!: () => void;
        const pendingProbe: Promise<void> = new Promise(resolve => { release = resolve; });
        let now = start + 100;
        let started = false;
        const transport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
           rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRecords: new SqliteSessionRecords(db), clock: clockFromDate(() => new Date(now)),
          tmuxAdapter: new TmuxAdapter(async () => {
            started = true;
            await pendingProbe;
            throw new Error("can't find session: " + name);
          }),
        });
        const pending = verb === "capture" ? transport.capture(name) : transport.send(name, "hello");
        expect(started).toBe(true);
        if (change.endsWith("successor")) {
          db.prepare("UPDATE sessions SET status='superseded' WHERE id=?").run(oldId);
          insert.run(newId, name);
          db.prepare("UPDATE nodes SET handover_at=? WHERE id='n'").run(new Date(start + 200).toISOString());
        }
        if (change === "different-pane successor" || change === "binding changed") {
          db.prepare("UPDATE bindings SET tmux_pane='%2' WHERE node_id='n'").run();
        }
        if (change !== "current occupant") {
          new SeededSeatIdentityStore(db).upsert({
            nodeId: mintNodeId("n"), verdict: "verified", evidenceSource: "pane_process", reason: null,
            evidence: { registeredPane: change === "same-pane successor" ? "%1" : "%2", observedPid: 123, observedCommand: "claude", matchedLayer: null },
            sessionName: name, observedAt: instantOf(new Date(start + 250)),
          });
        }
        now = start + 300;
        release();
        expect(await pending).toMatchObject({ ok: false, reason: "session_missing" });
        const stored = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n"));
        if (change === "current occupant") {
          expect(stored).toMatchObject({ reason: "session_missing", observedAt: new Date(start + 100).toISOString(), evidence: { registeredPane: "%1" } });
          expect(must(inventoryOver(db).ofRig(mintRigId("r"))[0])).toMatchObject({
            sessionStatus: "detached", storedSessionStatus: "running",
            startupStatus: "ready", lifecycleState: "detached",
          });
        } else {
          expect(stored).toMatchObject({ verdict: "verified", observedAt: new Date(start + 250).toISOString() });
          expect(must(inventoryOver(db).ofRig(mintRigId("r"))[0]).startupStatus).toBe("ready");
        }
      } finally { db.close(); }
    },
  );
});

// workspaces-pocg.10.5.4 survivor Q3: a registered pane that is null is not a positive tmux absence of that pane, so nothing is recorded.
describe("absence observation with no registered pane", () => {
  it("records nothing through the SeatWriter, and stores no verdict", async () => {
    const db = createFullTestDb();
    try {
      const name = "dev-impl@test-rig";
      db.prepare("INSERT INTO rigs(id,name) VALUES('r','test-rig')").run();
      db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES('n','r','dev.impl','claude-code')").run();
      db.prepare("INSERT INTO sessions(id,node_id,session_name,status,startup_status,created_at) VALUES(?,'n',?,'running','ready','2026-07-02 12:00:00')").run(ulid(Date.parse("2026-07-02T12:00:00.000Z")), name);
      db.prepare("INSERT INTO bindings(id,node_id,attachment_type,tmux_session,tmux_pane) VALUES('b','n','tmux',?,NULL)").run(name);
      const recorded: unknown[] = [];
      class RecordingWriter extends SqliteSeatWriter {
        override recordIdentityVerdict(...args: Parameters<SqliteSeatWriter["recordIdentityVerdict"]>): ReturnType<SqliteSeatWriter["recordIdentityVerdict"]> {
          recorded.push(args);
          return super.recordIdentityVerdict(...args);
        }
      }
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new RecordingWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
         rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRecords: registry.sessionRecords,
        tmuxAdapter: new TmuxAdapter(() => Promise.reject(new Error("can't find session: " + name))),
      });
      expect(await transport.send(name, "hello")).toMatchObject({ ok: false, reason: "session_missing" });
      expect(recorded).toHaveLength(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });
});
