// workspaces-pocg.9 U11a-3: the outbox row's two lifecycles for a test that builds a SessionTransport, a StartupOrchestrator or a RestoreOrchestrator: the real classes over the
// database the test already hands that class (a plain function of the db, never a hidden global).
import type Database from "better-sqlite3";
import { MessageStore, OutboxHandler } from "../../src/adapters/sqlite-outbox-entries.js";
import type { OutboxPorts } from "../../src/domain/outbox-ports.js";
import type { OutboxQuestionsOf } from "../../src/domain/rsi/outbox-source.js";
import { DbSeatDirectory } from "../../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../../src/adapters/sqlite-session-records.js";
import { FarSeatDirectory } from "../../src/domain/seat-messaging/far-daemon.js";
import type { SeatDirectory } from "../../src/domain/seat-messaging/pump-ports.js";

/** For curated schemas that have no seat bindings or occupant-tenure tables. */
export const noSeatBindingsDirectory: SeatDirectory = { fate: () => ({ kind: "gone", reason: "fixture has no seat bindings" }) };
/** For curated schemas without the occupant-tenure records the directory requires. */
export const noSeatRecordsDirectory: SeatDirectory = { fate: () => ({ kind: "gone", reason: "fixture has no seat-directory records" }) };

export function testOutboxPorts(db: Database.Database): OutboxPorts {
  return { outbox: new OutboxHandler(db), seatMessages: new MessageStore(db), seatDirectory: new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))) };
}

/** For a fixture whose database is a hand-made stand-in typed `any` (compaction-preparation.test.ts): the same bundle, over whatever that stand-in is. */
export function testOutboxPortsOver(db: unknown): OutboxPorts {
  return testOutboxPorts(db as Database.Database);
}

/** The outbox-unsettled questions over a read's own connection, as the composition root hands them to the RSI sources. */
export const testOutboxQuestionsOf: OutboxQuestionsOf = (db) => new OutboxHandler(db);
