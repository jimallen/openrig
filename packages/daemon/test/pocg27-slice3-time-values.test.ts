import { clockFromDate } from "./helpers/clock-from-date.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { OutboxHandlerError } from "../src/domain/outbox-handler.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import type { SeatMessagingPorts } from "../src/domain/seat-messaging/pump-ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { InvalidTimeValueError, instantOf, parseInstant } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
});

function readPortParam(relPath: string, interfaceName: string, methodName: string, paramName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isMethodSignature(member) && ts.isIdentifier(member.name) && member.name.text === methodName) {
          for (const p of member.parameters) {
            if (ts.isIdentifier(p.name) && p.name.text === paramName && p.type) {
              found = p.type.getText(sf);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${methodName}(${paramName}) not found in ${relPath}`);
  return found;
}

function makePorts(gated: boolean): SeatMessagingPorts {
  return {
    gateFor: () => (gated ? {
      version: 1,
      lookup: () => Promise.resolve({ kind: "not_seen" as const }),
    } : null),
    hopFor: () => (gated ? {
      attempt: () => Promise.resolve({ kind: "sent" as const }),
    } : null),
  };
}

describe("workspaces-pocg.27 Slice 3: SeatMessages Instant value objects", () => {
  it("pins all 9 SeatMessages time parameters to Instant", () => {
    const file = "../src/domain/seat-messaging/message-store.ts";
    expect(readPortParam(file, "SeatMessages", "recordUndeliverable", "atIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "cancel", "atIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "handOverFromRetiringOccupant", "sinceIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "countTakenSince", "sinceIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "deliveredSinceUnpumped", "sinceIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "adoptHeld", "atIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "endedSince", "sinceIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "unreturnedSince", "sinceIso")).toBe("Instant");
    expect(readPortParam(file, "SeatMessages", "unboundRemoteClosedSince", "sinceIso")).toBe("Instant");
  });

  it("negative controls: parseInstant and instantOf reject missing, unparseable, non-canonical, and invalid times", () => {
    for (const bad of ["", "not-a-date", "2026-11-15T23:06:06Z", "2026-11-15 23:06:06", "2026-11-16T01:06:06+02:00"]) {
      expect(() => parseInstant(bad), bad).toThrow(InvalidTimeValueError);
    }
    expect(() => instantOf(new Date(Number.NaN))).toThrow(InvalidTimeValueError);
  });

  it("SeatMessagingHealthSource throws InvalidTimeValueError on invalid clock Date and passes canonical Instant on valid Date", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const endedSpy = vi.spyOn(store, "endedSince");
    const unboundSpy = vi.spyOn(store, "unboundRemoteClosedSince");
    const unreturnedSpy = vi.spyOn(store, "unreturnedSince");

    const now = new Date("2026-11-16T10:00:00.250Z");
    const valid = new SeatMessagingHealthSource(store, makePorts(false), clockFromDate(() => now));
    expect(valid.coverage()).toEqual([]);
    expect(endedSpy).toHaveBeenCalledWith("2026-11-15T10:00:00.250Z");
    expect(unboundSpy).toHaveBeenCalledWith("2026-11-15T10:00:00.250Z");
    expect(unreturnedSpy).toHaveBeenCalledWith("2026-11-15T10:00:00.250Z");

    const broken = new SeatMessagingHealthSource(store, makePorts(false), clockFromDate(() => new Date(Number.NaN)));
    let caught: unknown;
    try {
      broken.coverage();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InvalidTimeValueError);
    if (caught instanceof InvalidTimeValueError) {
      expect(caught.code).toBe("invalid_time_value");
    }
  });

  it("PumpHandOff normalizes canonical, no-ms, SQLite UTC, and offset sinceIso to canonical Instant and preserves invalid_hand_over_since / unpumped behavior", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);

    const makeHandOff = (gated: boolean): PumpHandOff => {
      const ports = makePorts(gated);
      const pump = new MessagePump({
        store,
        ports,
        directory: { fate: () => ({ kind: "gone", reason: "stub" }) },
        held: { status: () => "held" },
        senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) },
        clock: systemClock,
        sleep: nodeSleep,
        timers: nodeTimerPort,
      });
      return new PumpHandOff(store, pump, ports);
    };

    const pumped = makeHandOff(true);
    const unpumped = makeHandOff(false);
    const handOverSpy = vi.spyOn(store, "handOverFromRetiringOccupant");
    const countSpy = vi.spyOn(store, "countTakenSince");
    const deliveredSpy = vi.spyOn(store, "deliveredSinceUnpumped");

    const validCases: [string, string][] = [
      ["2026-11-15T23:06:06.250Z", "2026-11-15T23:06:06.250Z"],
      ["2026-11-15T23:06:06Z", "2026-11-15T23:06:06.000Z"],
      ["2026-11-15 23:06:06", "2026-11-15T23:06:06.000Z"],
      ["2026-11-16T01:06:06+02:00", "2026-11-15T23:06:06.000Z"],
    ];

    for (const [raw, expected] of validCases) {
      handOverSpy.mockClear();
      countSpy.mockClear();
      deliveredSpy.mockClear();

      pumped.handOverFromRetiringOccupant("worker@r", raw, "tag1");
      expect(handOverSpy, `pumped handOver ${raw}`).toHaveBeenCalledWith("worker@r", expected, "tag1", targetNode.noLocalNode());

      pumped.countHandOverSince("worker@r", raw);
      expect(countSpy, `pumped count ${raw}`).toHaveBeenCalledWith("worker@r", expected);

      unpumped.handOverFromRetiringOccupant("worker@r", raw, "tag1");
      expect(deliveredSpy, `unpumped handOver ${raw}`).toHaveBeenCalledWith("worker@r", expected);
    }

    handOverSpy.mockClear();
    countSpy.mockClear();
    deliveredSpy.mockClear();
    for (const bad of ["", "not-a-date"]) {
      expect(() => pumped.handOverFromRetiringOccupant("worker@r", bad, "tag1"), `pumped handOver ${bad}`).toThrow(OutboxHandlerError);
      expect(() => pumped.countHandOverSince("worker@r", bad), `pumped count ${bad}`).toThrow(OutboxHandlerError);
      expect(unpumped.handOverFromRetiringOccupant("worker@r", bad, "tag1"), `unpumped handOver ${bad}`)
        .toEqual({ carried: [], reissued: [], notHandedOver: [] });
      expect(unpumped.countHandOverSince("worker@r", bad), `unpumped count ${bad}`).toBe(0);
    }
    expect(handOverSpy).not.toHaveBeenCalled();
    expect(countSpy).not.toHaveBeenCalled();
    expect(deliveredSpy).not.toHaveBeenCalled();
  });

  it("Sqlite MessageStore persists and queries canonical Instants byte-identically", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);

    const tOpen = parseInstant("2026-11-15T10:00:00.000Z");
    const tClose = parseInstant("2026-11-15T10:05:00.123Z");
    const tCancel = parseInstant("2026-11-15T10:06:00.456Z");
    const tAdopt = parseInstant("2026-11-15T10:07:00.789Z");

    store.accept({ messageClass: "content", id: messageId("m-undeliv"), seat: "w@r", sender: "s@r", body: "u" }, targetNode.noLocalNode());
    store.accept({ messageClass: "content", id: messageId("m-far"), seat: "w@r", sender: "s@r", body: "f" }, targetNode.noLocalNode());
    store.accept({ messageClass: "content", id: messageId("m-cancel"), seat: "w@r", sender: "s@r", body: "c" }, targetNode.noLocalNode());
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, delivery_state, class, lane, ts_dispatched)
      VALUES ('m-held', 's@r', 'w@r', 'h', 'retained', 'content', 2, ?)`).run(tOpen);

    expect(store.recordUndeliverable(messageId("m-undeliv"), "seat_gone", null, tClose, "seat_gone")).toBe(true);
    expect(store.recordUndeliverable(messageId("m-far"), "far_unbound", "q-ret", tClose, "far_unbound")).toBe(true);
    expect(store.cancel(messageId("m-cancel"), "done", tCancel, "op@r")).toBe(true);
    expect(store.adoptHeld(messageId("m-held"), tAdopt, "old-gen")).toBe(true);

    expect(db.prepare("SELECT message_closed_at FROM outbox_entries WHERE outbox_id = 'm-undeliv'").get())
      .toEqual({ message_closed_at: tClose });
    expect(db.prepare("SELECT message_closed_at, retired_at FROM outbox_entries WHERE outbox_id = 'm-cancel'").get())
      .toEqual({ message_closed_at: tCancel, retired_at: tCancel });
    expect(db.prepare("SELECT message_hold_released_at FROM outbox_entries WHERE outbox_id = 'm-held'").get())
      .toEqual({ message_hold_released_at: tAdopt });

    expect(store.endedSince(tOpen)).toEqual({ received: 0, returned: 1 });
    expect(store.unboundRemoteClosedSince(tOpen)).toBe(1);
    expect(store.unreturnedSince(tOpen)).toEqual([{ id: "m-undeliv", seat: "w@r", reason: "seat_gone" }]);
  });

  it("PumpHandOff reads SQLite UTC since (YYYY-MM-DD HH:MM:SS) as UTC under non-UTC TZ (Europe/Berlin and America/New_York), pumped and unpumped", () => {
    const prevTz = process.env["TZ"];
    const expectedIds = ["m-exact", "m-plus-30m", "m-plus-6h"];
    try {
      for (const tz of ["Europe/Berlin", "America/New_York"]) {
        process.env["TZ"] = tz;
        const db = createDb();
        opened.push(db);
        migrate(db, ALL_MIGRATIONS);
        const store = new MessageStore(db);

        const seedRows: [string, string][] = [
          ["m-minus-30m", "2026-12-07T05:30:00.000Z"],
          ["m-exact", "2026-12-07T06:00:00.000Z"],
          ["m-plus-30m", "2026-12-07T06:30:00.000Z"],
          ["m-plus-6h", "2026-12-07T12:00:00.000Z"],
        ];
        const insert = db.prepare(
          `INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, delivery_state, message_state, gate_recorded_at, delivered_at, class, lane, ts_dispatched)
           VALUES (?, 'sender@r', 'worker@r', 'body', 'delivered', 'received', ?, ?, 'content', 2, ?)`,
        );
        for (const [id, tsIso] of seedRows) insert.run(id, tsIso, tsIso, tsIso);

        const makeHandOff = (gated: boolean): PumpHandOff => {
          const ports = makePorts(gated);
          const pump = new MessagePump({
            store,
            ports,
            directory: { fate: () => ({ kind: "gone", reason: "stub" }) },
            held: { status: () => "held" },
            senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) },
            clock: systemClock,
            sleep: nodeSleep,
            timers: nodeTimerPort,
          });
          return new PumpHandOff(store, pump, ports);
        };

        const unpumped = makeHandOff(false);
        expect(unpumped.countHandOverSince("worker@r", "2026-12-07 06:00:00"), `${tz} unpumped count`).toBe(3);
        expect(unpumped.handOverFromRetiringOccupant("worker@r", "2026-12-07 06:00:00", "tag-u").notHandedOver, `${tz} unpumped ids`)
          .toEqual(expectedIds);

        const pumped = makeHandOff(true);
        expect(pumped.countHandOverSince("worker@r", "2026-12-07 06:00:00"), `${tz} pumped count`).toBe(3);
        expect(pumped.handOverFromRetiringOccupant("worker@r", "2026-12-07 06:00:00", "tag-p").carried.map((c) => c.original), `${tz} pumped ids`)
          .toEqual(expectedIds);
      }
    } finally {
      if (prevTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = prevTz;
    }
  });

  it("MessagePump.cancel persists canonical Instant to message_closed_at and retired_at (kills X3)", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const cancelIso = "2026-11-15T10:06:00.456Z";
    const pump = new MessagePump({
      store,
      ports: makePorts(true),
      directory: { fate: () => ({ kind: "gone", reason: "stub" }) },
      held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) },
      clock: { now: () => parseInstant(cancelIso) },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });

    const id = messageId("m-pump-cancel");
    store.accept({ messageClass: "content", id, seat: "w@r", sender: "s@r", body: "cancel me" }, targetNode.noLocalNode());
    expect(pump.cancel(id, "done", "op@r")).toBe(true);
    expect(db.prepare("SELECT message_closed_at, retired_at FROM outbox_entries WHERE outbox_id = ?").get(id))
      .toEqual({ message_closed_at: cancelIso, retired_at: cancelIso });
  });
});
