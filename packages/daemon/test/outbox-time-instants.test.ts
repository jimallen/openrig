import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { publicOutboxEntry } from "../src/domain/outbox-handler.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { parseInstant } from "../src/domain/time-values.js";
import { describeHeld } from "../src/domain/seat-messaging/held-messages.js";
import { nativeNoticeText } from "../src/domain/native-inbox-settlement.js";

// workspaces-pocg.15.1: the six outbox and seat-message time fields are Instants minted at the adapter. A stored time that is
// canonical ISO or SQLite's UTC datetime text becomes an Instant; any other text travels as null plus its raw text, and the row still lists.
// Run under TZ=Europe/Berlin so a local-time read of SQLite's UTC text shows (23:00Z the day before, not 00:00Z).

let db: Database.Database;
beforeEach(() => {
  db = createDb(":memory:");
  migrate(db, ALL_MIGRATIONS);
});
afterEach(() => db.close());

const insert = (id: string, extra: Record<string, string | number | null> = {}, tsDispatched = "2031-03-04T10:00:00.000Z") => {
  db.prepare("INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, delivery_state, ts_dispatched) VALUES (?, 'a@r', 'd@r', 'b', 'pending', ?)").run(id, tsDispatched);
  for (const [column, value] of Object.entries(extra)) db.prepare(`UPDATE outbox_entries SET ${column} = ? WHERE outbox_id = ?`).run(value, id);
};

describe("OutboxEntry deliveredAt, retiredAt, nativeWrittenAt are Instants, with the stored text beside them", () => {
  it("SQLite UTC datetime text is read as UTC; canonical ISO is read as written", () => {
    insert("o1", { delivered_at: "2031-03-04 00:00:00", retired_at: "2031-03-04T00:00:30.000Z", native_written_at: "2031-03-04 00:01:00", native_nonce: "n" });
    const entry = new OutboxHandler(db, new DeliveryAttributionLedger()).getById("o1")!;
    expect(entry.deliveredAt).toBe(parseInstant("2031-03-04T00:00:00.000Z"));
    expect(entry.deliveredAtText).toBe("2031-03-04 00:00:00");
    expect(entry.retiredAt).toBe(parseInstant("2031-03-04T00:00:30.000Z"));
    expect(entry.retiredAtText).toBe("2031-03-04T00:00:30.000Z");
    expect(entry.nativeWrittenAt).toBe(parseInstant("2031-03-04T00:01:00.000Z"));
    expect(entry.nativeWrittenAtText).toBe("2031-03-04 00:01:00");
  });

  it("damaged stored text still lists: null Instant, the raw text beside it, no throw", () => {
    insert("o2", { delivered_at: "last tuesday", retired_at: "", native_written_at: "2031-13-45T99:00:00Z", native_nonce: "n" });
    const entry = new OutboxHandler(db, new DeliveryAttributionLedger()).getById("o2")!;
    expect(entry.deliveredAt).toBeNull();
    expect(entry.deliveredAtText).toBe("last tuesday");
    expect(entry.retiredAt).toBeNull();
    expect(entry.retiredAtText).toBe("");
    expect(entry.nativeWrittenAt).toBeNull();
    expect(entry.nativeWrittenAtText).toBe("2031-13-45T99:00:00Z");
    expect(new OutboxHandler(db, new DeliveryAttributionLedger()).listForSender("a@r", 10).map((e) => e.outboxId)).toEqual(["o2"]);
  });

  it("ISO-Z seconds yields a canonical Instant while retaining stored text", () => {
    insert("seconds", { delivered_at: "2031-03-04T00:00:00Z" });
    const entry = new OutboxHandler(db, new DeliveryAttributionLedger()).getById("seconds")!;
    expect(entry.deliveredAt).toBe("2031-03-04T00:00:00.000Z");
    expect(entry.deliveredAtText).toBe("2031-03-04T00:00:00Z");
  });

  it("invalid stored times yield null with the raw text (impossible date, offset, wrong fraction, no Z, SQLite fraction)", () => {
    const bad = ["2031-02-30T00:00:00.000Z", "2031-03-04T00:00:00+02:00", "2031-03-04T00:00:00.0Z", "2031-03-04T00:00:00.000", "2031-02-30 00:00:00", "2031-03-04 00:00:00.000"];
    bad.forEach((text, i) => {
      insert(`ob${i}`, { delivered_at: text });
      const entry = new OutboxHandler(db, new DeliveryAttributionLedger()).getById(`ob${i}`)!;
      expect(entry.deliveredAt, text).toBeNull();
      expect(entry.deliveredAtText, text).toBe(text);
    });
  });

  it("an unset time is null in both", () => {
    insert("o3");
    const entry = new OutboxHandler(db, new DeliveryAttributionLedger()).getById("o3")!;
    expect(entry.deliveredAt).toBeNull();
    expect(entry.deliveredAtText).toBeNull();
  });

  it("the public entry prints the stored text under the old names and carries no Text twin", () => {
    insert("o4", { delivered_at: "2031-03-04 00:00:00", retired_at: "weird", native_written_at: "2031-03-04T00:01:00.000Z", native_nonce: "n" });
    const shown = publicOutboxEntry(new OutboxHandler(db, new DeliveryAttributionLedger()).getById("o4")!);
    expect(shown["deliveredAt"]).toBe("2031-03-04 00:00:00");
    expect(shown["retiredAt"]).toBe("weird");
    expect(shown["nativeWrittenAt"]).toBe("2031-03-04T00:01:00.000Z");
    expect(Object.keys(shown).filter((k) => k.endsWith("Text"))).toEqual([]);
  });

  it("an unset delivery time prints as null, and the nonce never leaves", () => {
    insert("o5");
    const shown = publicOutboxEntry(new OutboxHandler(db, new DeliveryAttributionLedger()).getById("o5")!);
    expect(shown["deliveredAt"]).toBeNull();
    expect(Object.keys(shown)).not.toContain("nativeNonce");
  });
});

describe("StoredMessage.acceptedAt and OpenSeatSummary.oldestAcceptedAt are Instants, with the stored text beside them", () => {
  const message = (id: string, ts: string) => insert(id, { message_state: "accepted", message_id: id }, ts);

  it("3gvk: both summaries choose the oldest instant across stored spellings", () => {
    message("old", "2031-03-04T10:00:00.000Z"); message("new", "2031-03-04 11:00:00");
    const store = new MessageStore(db, new DeliveryAttributionLedger());
    expect(store.openFor("d@r")?.oldestAcceptedAtText).toBe("2031-03-04T10:00:00.000Z");
    expect(store.openBySeat()[0]?.oldestAcceptedAtText).toBe("2031-03-04T10:00:00.000Z");
  });

  it("3gvk: an open message whose time no reading parses makes the oldest unknown, in both summaries", () => {
    // Fail safe (CoS 08:31Z): it may be the oldest, so neither summary reports a readable newer time as the oldest.
    message("old", "2031-03-04T10:00:00.000Z"); message("damaged", "not a time");
    const store = new MessageStore(db, new DeliveryAttributionLedger());
    expect(store.openFor("d@r")).toMatchObject({ open: 2, oldestAcceptedAt: null, oldestAcceptedAtText: "not a time" });
    expect(store.openBySeat()[0]).toMatchObject({ open: 2, oldestAcceptedAt: null, oldestAcceptedAtText: "not a time" });
  });

  it("3gvk: openBySeat selects the oldest instant independently", () => {
    message("old", "2031-03-04T10:00:00.000Z"); message("new", "2031-03-04 11:00:00");
    expect(new MessageStore(db, new DeliveryAttributionLedger()).openBySeat()[0]?.oldestAcceptedAtText).toBe("2031-03-04T10:00:00.000Z");
  });

  it("headOf and openBySeat read SQLite UTC text as UTC", () => {
    message("m1", "2031-03-04 00:00:00");
    const store = new MessageStore(db, new DeliveryAttributionLedger());
    const head = store.headOf("d@r")!;
    expect(head.acceptedAt).toBe(parseInstant("2031-03-04T00:00:00.000Z"));
    expect(head.acceptedAtText).toBe("2031-03-04 00:00:00");
    const [summary] = store.openBySeat();
    expect(summary!.oldestAcceptedAt).toBe(parseInstant("2031-03-04T00:00:00.000Z"));
    expect(summary!.oldestAcceptedAtText).toBe("2031-03-04 00:00:00");
    expect(store.openFor("d@r")).toEqual({ open: 1, oldestAcceptedAt: parseInstant("2031-03-04T00:00:00.000Z"), oldestAcceptedAtText: "2031-03-04 00:00:00" });
  });

  it("damaged stored text still lists: null Instant and the raw text", () => {
    message("m2", "yesterday");
    const store = new MessageStore(db, new DeliveryAttributionLedger());
    expect(store.headOf("d@r")).toMatchObject({ acceptedAt: null, acceptedAtText: "yesterday" });
    expect(store.openBySeat()).toMatchObject([{ oldestAcceptedAt: null, oldestAcceptedAtText: "yesterday" }]);
    expect(store.openFor("d@r")).toEqual({ open: 1, oldestAcceptedAt: null, oldestAcceptedAtText: "yesterday" });
  });
});

describe("GateRecord.recordedAt is an Instant, and the stored text is what recordReceived writes", () => {
  it("recordReceived writes the record's own text to gate_recorded_at and delivered_at", () => {
    insert("g1", { message_state: "attempting", message_id: "g1" });
    const store = new MessageStore(db, new DeliveryAttributionLedger());
    const text = "2031-03-04 00:00:00";
    expect(store.recordReceived({ id: messageId("g1"), recordedAt: parseInstant("2031-03-04T00:00:00.000Z"), recordedAtText: text, nonce: null }, 1)).toBe(true);
    expect(db.prepare("SELECT gate_recorded_at AS g, delivered_at AS d FROM outbox_entries WHERE outbox_id = 'g1'").get()).toEqual({ g: text, d: text });
  });

  it("a record whose time is no moment still marks the message received, with its text as written", () => {
    insert("g2", { message_state: "attempting", message_id: "g2" });
    const store = new MessageStore(db, new DeliveryAttributionLedger());
    expect(store.recordReceived({ id: messageId("g2"), recordedAt: null, recordedAtText: "garbled", nonce: null }, 1)).toBe(true);
    expect(db.prepare("SELECT gate_recorded_at AS g FROM outbox_entries WHERE outbox_id = 'g2'").get()).toEqual({ g: "garbled" });
  });
});

describe("the readers say what the stored text says, and say nothing when the time is no moment", () => {
  it("describeHeld: a damaged oldest time (null Instant) is no held reading, never a reading of 1970", () => {
    const now = Date.parse("2031-03-04T12:00:00.000Z");
    expect(describeHeld({ open: 2, oldestAcceptedAt: null }, now)).toBeNull();
    expect(describeHeld({ open: 2, oldestAcceptedAt: parseInstant("2031-03-04T00:00:00.000Z") }, now)).toMatchObject({ count: 2, oldestAt: "2031-03-04T00:00:00.000Z" });
  });

  it("the delivery notice names the write time as stored (SQLite text as written, not re-minted) and says earlier when there is none", () => {
    const row = { outboxId: "o-1", destinationSession: "d@r" };
    expect(nativeNoticeText({ ...row, nativeWrittenAtText: "2031-03-04 00:01:00" }, "was not confirmed")).toContain("written 2031-03-04 00:01:00)");
    expect(nativeNoticeText({ ...row, nativeWrittenAtText: null }, "was not confirmed")).toContain("written earlier)");
  });
});
