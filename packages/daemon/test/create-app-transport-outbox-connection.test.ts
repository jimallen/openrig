import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

/**
 * workspaces-pocg.9.12 (the adjacent seam verify-sec recorded when reviewing pocg.9.2): SessionTransport (before pocg.17: attempt built its own OutboxHandler over
 * its own connection, so a transport on one connection and the route outbox on another commit a message and look for it in different databases.
 * createApp refuses that composition, as pocg.9.2 does for a guard and an outbox. The composition census (startup, hand-built tests) has no such
 * split, so this refuses nothing that exists; it closes the hand-built one.
 */
function database(): Database.Database { const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS); return db; }

/** createApp over `db`, with a transport on `transportDb` (when given) and an outbox on `outboxDb` (when given). */
function compose(db: Database.Database, transportDb?: Database.Database, outboxDb?: Database.Database): () => unknown {
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  const setup = createTestApp(db, { tmux });
  const sessionTransport = transportDb
    ? new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(transportDb), seatInventoryFacts: testSeatInventoryFacts(transportDb), seatWriter: new SqliteSeatWriter(transportDb, new SessionRegistry(new SqliteSessionRecords(transportDb))), host: fixedHostEnvironment(), tmuxAdapter: tmux, rigRepo: new RigRepository(new SqliteRigRepositoryRecords(transportDb)), sessionRecords: new SqliteSessionRecords(transportDb), outboxPorts: testOutboxPorts(transportDb), sleep: async () => { await Promise.resolve(); } })
    : undefined;
  return () => createApp({ ...setup.appDependencies, sessionTransport, ...(outboxDb ? { outboxHandler: new OutboxHandler(outboxDb) } : {}) });
}

describe("createApp: a session transport and the route outbox must share one connection", () => {
  it("a transport on one connection and an outbox on another is refused", () => {
    const db = database();
    expect(compose(db, db, database())).toThrow("createApp: sessionTransport and outboxHandler must share the same db handle");
  });

  it("the same split with the transport on the other side is refused too", () => {
    const db = database();
    expect(compose(db, database(), db)).toThrow("sessionTransport and outboxHandler must share the same db handle");
  });

  it("positive control: a transport and an outbox on one connection construct", () => {
    const db = database();
    expect(compose(db, db, db)).not.toThrow();
  });

  it("partial compositions are untouched: a transport with no outbox constructs (even on another connection)", () => {
    const db = database();
    expect(compose(db, database())).not.toThrow();
  });
});
