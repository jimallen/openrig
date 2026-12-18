import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
// workspaces-pocg.17 (pocg.9 U11a-3): the outbox ports are injected through RestoreOrchestrator -> StartupOrchestrator -> SessionTransport, and no domain code builds the
// concrete classes. What is pinned here: (1) the bundle's connection guard, and that SessionTransport and StartupOrchestrator refuse a split bundle at construction;
// (2) the wiring of RestoreOrchestrator (its own guard, the bundle and `startupSleep` handed to the StartupOrchestrator it builds inline), as CODE LINES, because a full
// RestoreOrchestrator needs a dozen collaborators and a cast the test-type baseline does not allow; (3) no file under src/domain constructs OutboxHandler / MessageStore.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeSessionTransport } from "../src/adapters/sqlite-session-transport-composition.js";
import type { OutboxPorts } from "../src/domain/outbox-ports.js";
import { assertSqliteOutboxPortsShare } from "../src/adapters/sqlite-outbox-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) if (db.open) db.close(); });

function world() {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); open.push(db);
  const other = createDb(); migrate(other, ALL_MIGRATIONS); open.push(other);
  return { db, other, composedRigRepo: composeRigRepository(db), sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), tmux: tmuxStub({}) };
}

describe("assertSqliteOutboxPortsShare: the bundle's halves write on the connection of the class that holds them", () => {
  it("accepts a bundle built over the class's own database", () => {
    const w = world();
    expect(() => { assertSqliteOutboxPortsShare(w.db, testOutboxPorts(w.db), "Owner"); }).not.toThrow();
  });

  it("refuses a bundle whose outbox is on another connection, naming the owner", () => {
    const w = world();
    const ports: OutboxPorts = { outbox: new OutboxHandler(w.other), seatMessages: new MessageStore(w.db), seatDirectory: testOutboxPorts(w.db).seatDirectory };
    expect(() => { assertSqliteOutboxPortsShare(w.db, ports, "Owner"); }).toThrow(/Owner requires outboxPorts bound to the SAME database connection/);
  });

  it("refuses a bundle whose seat-message lane is on another connection", () => {
    const w = world();
    const ports: OutboxPorts = { outbox: new OutboxHandler(w.db), seatMessages: new MessageStore(w.other), seatDirectory: testOutboxPorts(w.db).seatDirectory };
    expect(() => { assertSqliteOutboxPortsShare(w.db, ports, "Owner"); }).toThrow(/SAME database connection/);
  });
});

describe("the chain's classes refuse a split bundle at construction", () => {
  it("SessionTransport: control (own db) is built, a split bundle is refused", () => {
    const w = world();
    const deps = { seatHistory: testSeatHistory(w.db), seatInventoryFacts: testSeatInventoryFacts(w.db), seatWriter: new SqliteSeatWriter(w.db, w.sessionRegistry), sessionRecords: new SqliteSessionRecords(w.db), tmuxAdapter: w.tmux, host: fixedHostEnvironment(), eventBus: w.eventBus };
    expect(() => composeSessionTransport(w.composedRigRepo, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, ...deps, outboxPorts: testOutboxPorts(w.db) })).not.toThrow();
    expect(() => composeSessionTransport(w.composedRigRepo, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, ...deps, outboxPorts: testOutboxPorts(w.other) })).toThrow(/SessionTransport requires outboxPorts bound to the SAME database connection/);
  });

  it("StartupOrchestrator: control is built, a split bundle is refused (by the SessionTransport it composes)", () => {
    const w = world();
    const deps = { db: w.db, launchObservations: new SqliteAppliedLaunchObservations(w.db), seatHistory: testSeatHistory(w.db), seatInventoryFacts: testSeatInventoryFacts(w.db), seatWriter: new SqliteSeatWriter(w.db, w.sessionRegistry), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(w.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(w.db)), sessionRecords: new SqliteSessionRecords(w.db), eventBus: w.eventBus, tmuxAdapter: w.tmux };
    expect(() => composeStartupOrchestrator(w.composedRigRepo, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, ...deps, outboxPorts: testOutboxPorts(w.db) })).not.toThrow();
    expect(() => composeStartupOrchestrator(w.composedRigRepo, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, ...deps, outboxPorts: testOutboxPorts(w.other) })).toThrow(/SAME database connection/);
  });

  it("workspaces-pocg.10.5.4: the SessionTransport a StartupOrchestrator composes records through the writer it was handed", () => {
    const w = world();
    const seatWriter = new SqliteSeatWriter(w.db, w.sessionRegistry);
    const orchestrator = composeStartupOrchestrator(w.composedRigRepo, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: w.db, launchObservations: new SqliteAppliedLaunchObservations(w.db), seatHistory: testSeatHistory(w.db), seatInventoryFacts: testSeatInventoryFacts(w.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(w.db)), seatWriter, host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(w.db), sessionRecords: w.sessionRegistry.sessionRecords, eventBus: w.eventBus, tmuxAdapter: w.tmux, outboxPorts: testOutboxPorts(w.db) });
    expect(Reflect.get(Reflect.get(orchestrator, "sessionTransport") as object, "seatWriter")).toBe(seatWriter);
  });
});

/** Code lines of a source file: comments dropped (a comment that names the old shape cannot satisfy a pin). */
const codeOf = (rel: string): string => readFileSync(join(SRC, rel), "utf8").split("\n").map((l) => l.replace(/^\s*\/\/.*$/, "").replace(/\s\/\/.*$/, "")).filter((l) => l.trim() !== "").join("\n");

describe("RestoreOrchestrator's wiring (pinned as code lines)", () => {
  const restore = codeOf("adapters/sqlite-restore-composition.ts");

  it("startup composes a fresh ledger on the same connection and custody", () => {
    const startup = codeOf("startup.ts");
    expect(startup).toContain("outbox: outboxHandlerInstance");
    const adapter = codeOf("adapters/sqlite-outbox-entries.ts");
    expect(adapter).toContain("messageLedger(): MessageLedger { return composeMessageLedger(this.db, this); }");
  });

  it("its constructor refuses a bundle on another connection", () => {
    expect(restore).toMatch(/assertSqliteOutboxPortsShare\(db, deps\.outboxPorts, "RestoreOrchestrator"\)/);
  });

  it("the StartupOrchestrator its adapter builds receives the bundle and the injectable sleep", () => {
    const at = restore.indexOf("composeStartupOrchestrator(");
    expect(at, "the composition is in the file").toBeGreaterThan(-1);
    const call = restore.slice(at, restore.indexOf("});", at));
    expect(call).toContain("outboxPorts: deps.outboxPorts");
    expect(call).toMatch(/deps\.startupSleep \? \{ sleep: deps\.startupSleep \} : \{\}/);
    const composer = codeOf("adapters/sqlite-lifecycle-a-composition.ts");
    expect(composer).toMatch(/composeSessionTransport\(rig,[\s\S]*outboxPorts: deps\.outboxPorts/);
    expect(composer).toMatch(/new StartupOrchestrator\(\{[^\n]*sessionTransport: resolvedSessionTransport[^\n]*sleep: deps\.sleep/);
  });

  it("the pin reader finds the construction and not a comment (negative control)", () => {
    expect(codeOf("domain/outbox-ports.ts")).not.toContain("// A class that runs");
  });
});

describe("no domain file builds the concrete outbox classes (the import the ratchet forbids)", () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
  const LEAK = /new (?:OutboxHandler|MessageStore)\(|from "[^"]*adapters\/sqlite-outbox-entries\.js"/;

  it("the pattern finds a construction and an adapter import (positive controls)", () => {
    expect(LEAK.test("const o = new OutboxHandler(db);")).toBe(true);
    expect(LEAK.test('import { MessageStore } from "../adapters/sqlite-outbox-entries.js";')).toBe(true);
    expect(LEAK.test("const ports: OutboxPorts = injected;")).toBe(false);
  });

  it("none of the domain's files matches (population printed)", () => {
    const files = walk(join(SRC, "domain"));
    expect(files.length, `domain files scanned: ${String(files.length)}`).toBeGreaterThan(300);
    const hits = files.filter((f) => readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).some((l) => LEAK.test(l)));
    expect(hits.map((f) => f.slice(SRC.length))).toEqual([]);
  });
});
