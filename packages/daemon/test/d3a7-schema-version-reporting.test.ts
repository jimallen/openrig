import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteSchemaVersionReader } from "../src/adapters/sqlite-schema-version.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { EventLoopMonitor } from "../src/domain/event-loop-monitor.js";
import { createNodeEventLoopProbe } from "../src/adapters/node-event-loop-probe.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import {
  createAppliedSchemaVersion,
  snapshotSchemaVersionReader,
  type SchemaVersionReader,
} from "../src/domain/schema-version.js";
import { createDaemon } from "../src/startup.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const SORTED_MIGRATIONS = [...ALL_MIGRATIONS].sort((a, b) => a.name.localeCompare(b.name));
const LATEST_MIGRATION = must(SORTED_MIGRATIONS[SORTED_MIGRATIONS.length - 1]).name;
const TOTAL_MIGRATIONS = SORTED_MIGRATIONS.length;
// The console spy sees the message before the daemon entrypoint timestamps its stream.
const MIGRATION_LOG_RE = /^\[startup\] migration applied: (.+)$/;

function extractAppliedMigrationLogs(calls: readonly (readonly unknown[])[]): string[] {
  const names: string[] = [];
  for (const args of calls) {
    const first = args[0];
    if (typeof first !== "string") continue;
    const match = MIGRATION_LOG_RE.exec(first);
    if (match) names.push(must(match[1]));
  }
  return names;
}

function readSchemaFromBody(body: unknown): { version: unknown; appliedCount: unknown } | undefined {
  if (typeof body !== "object" || body === null || !("schema" in body)) return undefined;
  const schema = body.schema;
  if (typeof schema !== "object" || schema === null || !("version" in schema) || !("appliedCount" in schema)) {
    return undefined;
  }
  return { version: schema.version, appliedCount: schema.appliedCount };
}

describe("workspaces-d3a7: AppliedSchemaVersion domain invariants and snapshot port", () => {
  it("constructs frozen valid empty and populated schema versions", () => {
    const empty = createAppliedSchemaVersion(null, 0);
    expect(empty).toEqual({ version: null, appliedCount: 0 });
    expect(Object.isFrozen(empty)).toBe(true);

    const populated = createAppliedSchemaVersion("146_watchdog_delivery_retry.sql", 143);
    expect(populated).toEqual({ version: "146_watchdog_delivery_retry.sql", appliedCount: 143 });
    expect(Object.isFrozen(populated)).toBe(true);
  });

  it("rejects invariant violations on count and version", () => {
    expect(() => createAppliedSchemaVersion(null, -1)).toThrow(RangeError);
    expect(() => createAppliedSchemaVersion("001_a.sql", 1.5)).toThrow(RangeError);
    expect(() => createAppliedSchemaVersion("001_a.sql", 0)).toThrow(RangeError);
    expect(() => createAppliedSchemaVersion(null, 1)).toThrow(RangeError);
    expect(() => createAppliedSchemaVersion("   ", 1)).toThrow(RangeError);
  });

  it("snapshotSchemaVersionReader reads the underlying port once eagerly and serves the snapshot thereafter", () => {
    let calls = 0;
    const underlying: SchemaVersionReader = {
      readAppliedSchema: () => {
        calls += 1;
        return createAppliedSchemaVersion(`00${String(calls)}_test.sql`, calls);
      },
    };
    const snapped = snapshotSchemaVersionReader(underlying);
    expect(calls).toBe(1);
    expect(snapped.readAppliedSchema()).toEqual({ version: "001_test.sql", appliedCount: 1 });
    expect(snapped.readAppliedSchema()).toEqual({ version: "001_test.sql", appliedCount: 1 });
    expect(calls).toBe(1);
  });
});

describe("workspaces-d3a7: SqliteSchemaVersionReader persistence adapter and migrate callbacks", () => {
  it("reads null/0 before schema_migrations exists, null/0 when empty, and tracks applied migrations", () => {
    const db = createDb(":memory:");
    try {
      const reader = new SqliteSchemaVersionReader(db);
      expect(reader.readAppliedSchema()).toEqual({ version: null, appliedCount: 0 });

      expect(migrate(db, [])).toEqual([]);
      expect(reader.readAppliedSchema()).toEqual({ version: null, appliedCount: 0 });

      const firstBatch = [
        { name: "002_second.sql", sql: "CREATE TABLE t2 (id TEXT PRIMARY KEY);" },
        { name: "001_first.sql", sql: "CREATE TABLE t1 (id TEXT PRIMARY KEY);" },
      ];
      const callbackNames: string[] = [];
      const applied = migrate(db, firstBatch, { onApplied: (m) => callbackNames.push(m.name) });
      expect(applied).toEqual(["001_first.sql", "002_second.sql"]);
      expect(callbackNames).toEqual(["001_first.sql", "002_second.sql"]);
      expect(reader.readAppliedSchema()).toEqual({ version: "002_second.sql", appliedCount: 2 });

      // Re-running emits nothing; adding a third emits only the third.
      callbackNames.length = 0;
      const next = migrate(
        db,
        [...firstBatch, { name: "003_third.sql", sql: "CREATE TABLE t3 (id TEXT PRIMARY KEY);" }],
        { onApplied: (m) => callbackNames.push(m.name) },
      );
      expect(next).toEqual(["003_third.sql"]);
      expect(callbackNames).toEqual(["003_third.sql"]);
      expect(reader.readAppliedSchema()).toEqual({ version: "003_third.sql", appliedCount: 3 });
    } finally {
      db.close();
    }
  });

  it("invokes onApplied immediately after each committed migration even if a later migration throws", () => {
    const db = createDb(":memory:");
    try {
      const callbackNames: string[] = [];
      expect(() =>
        migrate(
          db,
          [
            { name: "001_good.sql", sql: "CREATE TABLE good_tbl (id TEXT PRIMARY KEY);" },
            { name: "002_broken.sql", sql: "NOT VALID SQL SYNTAX;" },
          ],
          { onApplied: (m) => callbackNames.push(m.name) },
        ),
      ).toThrow();
      expect(callbackNames).toEqual(["001_good.sql"]);
      expect(new SqliteSchemaVersionReader(db).readAppliedSchema()).toEqual({
        version: "001_good.sql",
        appliedCount: 1,
      });
    } finally {
      db.close();
    }
  });
});

describe("workspaces-d3a7: daemon reports applied schema version and logs migrations at start", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makePrivateDbPath(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return path.join(dir, "private.sqlite");
  }

  it("fresh DB: /healthz reports the latest applied migration and count, and start logs one line per applied migration", async () => {
    const dbPath = makePrivateDbPath("d3a7-fresh-");
    const log = vi.spyOn(console, "log").mockImplementation(() => { return; });
    const daemon = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    try {
      const res = await daemon.app.request("/healthz");
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      expect(readSchemaFromBody(body)).toEqual({
        version: LATEST_MIGRATION,
        appliedCount: TOTAL_MIGRATIONS,
      });

      const logged = extractAppliedMigrationLogs(log.mock.calls);
      expect(logged).toEqual(SORTED_MIGRATIONS.map((m) => m.name));
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
    }
  });

  it("older DB migrating forward: proves before N via persistence port, logs only newly applied migrations, and reports after M on /healthz", async () => {
    const dbPath = makePrivateDbPath("d3a7-upgrade-");
    const cutCount = SORTED_MIGRATIONS.length - 3;
    const olderMigrations = SORTED_MIGRATIONS.slice(0, cutCount);
    const pendingMigrations = SORTED_MIGRATIONS.slice(cutCount);
    const beforeLatest = must(olderMigrations[olderMigrations.length - 1]).name;

    // Seed an older private DB at N migrations and confirm before-state via the persistence port.
    const seededDb = createDb(dbPath);
    try {
      migrate(seededDb, olderMigrations);
      expect(new SqliteSchemaVersionReader(seededDb).readAppliedSchema()).toEqual({
        version: beforeLatest,
        appliedCount: cutCount,
      });
    } finally {
      seededDb.close();
    }

    const log = vi.spyOn(console, "log").mockImplementation(() => { return; });
    const daemon = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    try {
      const res = await daemon.app.request("/healthz");
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      expect(readSchemaFromBody(body)).toEqual({
        version: LATEST_MIGRATION,
        appliedCount: TOTAL_MIGRATIONS,
      });

      const logged = extractAppliedMigrationLogs(log.mock.calls);
      expect(logged).toEqual(pendingMigrations.map((m) => m.name));
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
    }
  });

  it("already-current DB restart: logs zero migration lines and still reports the applied schema on /healthz", async () => {
    const dbPath = makePrivateDbPath("d3a7-restart-");

    // First boot applies all migrations.
    const firstLog = vi.spyOn(console, "log").mockImplementation(() => { return; });
    const first = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    first.eventLoopMonitor.stop();
    first.contextMonitor.stop();
    first.db.close();
    firstLog.mockRestore();

    // Second boot against the same private DB applies zero new migrations.
    const secondLog = vi.spyOn(console, "log").mockImplementation(() => { return; });
    const second = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    try {
      const res = await second.app.request("/healthz");
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      expect(readSchemaFromBody(body)).toEqual({
        version: LATEST_MIGRATION,
        appliedCount: TOTAL_MIGRATIONS,
      });
      expect(extractAppliedMigrationLogs(secondLog.mock.calls)).toEqual([]);
    } finally {
      second.eventLoopMonitor.stop();
      second.contextMonitor.stop();
      second.db.close();
    }
  });

  it("createApp serves injected SchemaVersionReader port both with and without eventLoopMonitor, and omits schema when unwired", async () => {
    const db = createFullTestDb();
    const fakeReader: SchemaVersionReader = {
      readAppliedSchema: () => createAppliedSchemaVersion("099_fake.sql", 99),
    };
    const monitor = new EventLoopMonitor({ probe: createNodeEventLoopProbe(), monotonicClock: nodeMonotonicClock, clock: systemClock });
    try {
      // Unwired: omitted (additive legacy contract)
      const legacy = createTestApp(db);
      expect(readSchemaFromBody(await (await legacy.app.request("/healthz")).json())).toBeUndefined();

      // Wired without eventLoopMonitor
      const withoutMonitor = createTestApp(db, { appDeps: { schemaVersion: fakeReader } });
      expect(readSchemaFromBody(await (await withoutMonitor.app.request("/healthz")).json())).toEqual({
        version: "099_fake.sql",
        appliedCount: 99,
      });

      // Wired with eventLoopMonitor
      const withMonitor = createTestApp(db, { eventLoopMonitor: monitor, appDeps: { schemaVersion: fakeReader } });
      expect(readSchemaFromBody(await (await withMonitor.app.request("/healthz")).json())).toEqual({
        version: "099_fake.sql",
        appliedCount: 99,
      });
    } finally {
      monitor.stop();
      db.close();
    }
  });
});
