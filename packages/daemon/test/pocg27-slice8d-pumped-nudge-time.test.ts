import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-pocg.27 (Slice 8d): PumpedNudge.at is StoredTime, minted via storedTimeOf in
// SqliteOutboxEntries.pumpedNudgesFor, and read as an Instant in QueueRepository.pumpedWake.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf, type StoredTime } from "../src/domain/time-values.js";
import type { PumpedNudge } from "../src/domain/outbox-handler.js";
import { MessageObligations } from "../src/domain/seat-messaging/pump-ports.js";
import type { MessageHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { must } from "./helpers/must.js";

function readPumpedNudgeAtTypeText(): string | null {
  const full = fileURLToPath(new URL("../src/domain/outbox-handler.ts", import.meta.url));
  const text = readFileSync(full, "utf8");
  const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: string | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === "PumpedNudge") {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === "at" && member.type) {
          found = member.type.getText(sf);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("workspaces-pocg.27 Slice 8d: PumpedNudge.at uses StoredTime", () => {
  let db: Database.Database;
  let outbox: OutboxHandler;
  let savedTz: string | undefined;

  beforeEach(() => {
    savedTz = process.env["TZ"];
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    outbox = new OutboxHandler(db);
  });

  afterEach(() => {
    if (savedTz === undefined) delete process.env["TZ"];
    else process.env["TZ"] = savedTz;
    db.close();
  });

  function insertNudge(id: string, auditPointer: string, dispatchedAt: string, state: string | null = "accepted"): void {
    outbox.record(
      { messageClass: "content",
        outboxId: id,
        senderSession: "daemon@kernel",
        destinationSession: "build-impl@r",
        body: "wake",
        auditPointer,
        identityProvenance: "transport:v1",
      },
      targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, "build-impl@r"),
    );
    db.prepare(`
      UPDATE outbox_entries
      SET class = 'nudge', delivery_state = 'pending', message_state = ?, message_pump_owned = 1, ts_dispatched = ?
      WHERE outbox_id = ?
    `).run(state, dispatchedAt, id);
  }

  it("AST type pin: PumpedNudge.at is declared as StoredTime (not bare string)", () => {
    expect(readPumpedNudgeAtTypeText()).toBe("StoredTime");
    const sample: PumpedNudge = {
      state: "accepted",
      delivery: "pending",
      seat: "build-impl@r",
      at: storedTimeOf("2026-12-07T12:00:00.000Z"),
      reason: null,
      evidence: null,
    };
    const typedAt: StoredTime = sample.at;
    expect(typedAt.text).toBe("2026-12-07T12:00:00.000Z");
  });

  it("SqliteOutboxEntries.pumpedNudgesFor mints StoredTime for ISO, SQLite UTC datetime, and unreadable timestamps without throwing", () => {
    insertNudge("n-iso", "q-8d", "2026-12-07T12:00:00.000Z");
    insertNudge("n-sqlite", "q-8d", "2026-12-07 12:05:00");
    insertNudge("n-corrupt", "q-8d", "not-a-timestamp");

    const rows = outbox.pumpedNudgesFor("q-8d");
    expect(rows).toHaveLength(3);
    expect(must(rows[0]).at).toEqual(storedTimeOf("2026-12-07T12:00:00.000Z"));
    expect(must(rows[0]).at.at).toBe("2026-12-07T12:00:00.000Z");
    expect(must(rows[1]).at).toEqual(storedTimeOf("2026-12-07 12:05:00"));
    expect(must(rows[1]).at.at).toBe("2026-12-07T12:05:00.000Z");
    expect(must(rows[1]).at.text).toBe("2026-12-07 12:05:00");
    expect(must(rows[2]).at).toEqual({ at: null, text: "not-a-timestamp" });
  });

  it("QueueRepository.pumpedWake reads PumpedNudge.at.at (UTC Instant), not local-timezone Date.parse(text)", () => {
    process.env["TZ"] = "America/New_York";
    insertNudge("n-utc", "q-utc", "2026-11-26 11:00:00");
    insertNudge("n-bad", "q-bad", "corrupt-time");

    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const handOff: MessageHandOff = {
      takes: () => true,
      targetAtAdmission: (seat) => targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, seat),
      accept: () => ({ kind: "conflict" }),
      adoptClaimed: () => undefined,
      awaitReceived: () => Promise.resolve("open"),
      cancel: () => false,
      drive: () => undefined,
      stagedPaste: () => null,
      holdContentLane: () => () => undefined,
      handOverFromRetiringOccupant: () => ({ carried: [], reissued: [], notHandedOver: [] }),
      countHandOverSince: () => 0,
    };
    queue.attachMessagePump(handOff, new MessageObligations(), () => outbox);

    const utcWake = queue.pumpedWake(mintQitemId("q-utc"));
    expect(utcWake).toEqual({
      kind: "open",
      nudgeResult: "retained:pump",
      sinceMs: Date.parse("2026-11-26T11:00:00.000Z"),
    });

    const badWake = queue.pumpedWake(mintQitemId("q-bad"));
    expect(badWake?.kind).toBe("open");
    if (badWake?.kind === "open") {
      expect(Number.isNaN(badWake.sinceMs)).toBe(true);
    }
  });
});
