// workspaces-egy6.15: `@openrig/daemon/daemon-lifecycle` is a narrow *-surface entry. Pins the package export, the names it carries (the read
// and the record type; no writer), what it imports, and that it reads, validated, the record the daemon's own adapter wrote.
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as surface from "../src/daemon-lifecycle-surface.js";
import { SqliteDaemonLifecycle } from "../src/adapters/sqlite-daemon-lifecycle.js";
import { mintBootEpoch, parseInstant } from "../src/domain/time-values.js";
import { createFullTestDb } from "./helpers/test-app.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
const T0 = parseInstant("2026-11-25T00:00:00.000Z");
const T1 = parseInstant("2026-11-25T00:05:00.000Z");

describe("@openrig/daemon/daemon-lifecycle surface", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("the package export points at the surface file", () => {
    expect(pkg.exports["./daemon-lifecycle"]).toEqual({ types: "./dist/daemon-lifecycle-surface.d.ts", import: "./dist/daemon-lifecycle-surface.js" });
  });

  it("carries exactly the read; no writer", () => {
    expect(Object.keys(surface).sort()).toEqual(["readDaemonLifecycleRecord"]);
  });

  it("imports only the database handle type, the adapter and the domain type", () => {
    const imports = [...readFileSync(new URL("../src/daemon-lifecycle-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["better-sqlite3", "./adapters/sqlite-daemon-lifecycle.js", "./domain/daemon-lifecycle.js", "./domain/daemon-lifecycle.js"]);
  });

  it("reads null before a boot, then the record the daemon wrote, boot then clean stop", () => {
    expect(surface.readDaemonLifecycleRecord(db)).toBeNull();
    const lifecycle = new SqliteDaemonLifecycle(db);
    const epoch = mintBootEpoch("epoch-1");
    lifecycle.recordBoot(epoch, T0);
    lifecycle.recordHeartbeat(T1);
    expect(surface.readDaemonLifecycleRecord(db)).toEqual({ bootEpoch: epoch, startedAt: T0, lastHeartbeatAt: T1, stoppedAt: null });
    lifecycle.recordStop(epoch, T1);
    expect(surface.readDaemonLifecycleRecord(db)?.stoppedAt).toBe(T1);
  });

  it("refuses a stored value that is not a canonical instant, and a database with no table", () => {
    db.prepare("INSERT INTO daemon_lifecycle (singleton, boot_epoch, started_at) VALUES (1, 'e', '2026-08-07T00:00:00Z')").run();
    expect(() => surface.readDaemonLifecycleRecord(db)).toThrow(/started_at/);
    const bare = new Database(":memory:");
    try {
      expect(() => surface.readDaemonLifecycleRecord(bare)).toThrow();
    } finally {
      bare.close();
    }
  });
});
