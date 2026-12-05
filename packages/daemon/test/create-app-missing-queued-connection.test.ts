import { it, expect } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
const reader = { openRowsFor: () => ({ rows: [], total: 0 }), openBodyFor: () => null, knownSeat: () => false, bodyOf: () => null };
const unconnected = { ...reader, sharesConnectionWith: (handle: object) => handle !== null };
Reflect.deleteProperty(unconnected, "sharesConnectionWith");
it("an unattested reader and a real outbox fail closed at composition", () => {
 const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
 try { const services = createTestApp(db); expect(() => createApp({ ...services, rigSpecExporter: services.composedRigSpecExporter, rigSpecPreflight: services.composedRigSpecPreflight, restoreOrchestrator: services.composedRestore, outboxHandler: new OutboxHandler(db), queuedMessages: unconnected })).toThrow("createApp: queuedMessages and outboxHandler must share the same db handle"); }
 finally { db.close(); }
});
it("an unattested reader with no outbox constructs", () => {
 const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
 try { const services = createTestApp(db); expect(() => createApp({ ...services, rigSpecExporter: services.composedRigSpecExporter, rigSpecPreflight: services.composedRigSpecPreflight, restoreOrchestrator: services.composedRestore, queuedMessages: unconnected })).not.toThrow(); }
 finally { db.close(); }
});
