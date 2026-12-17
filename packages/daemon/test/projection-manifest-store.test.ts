import { describe, it, expect, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteProjectionManifest } from "../src/adapters/sqlite-projection-manifest.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

describe("ProjectionManifestStore — P20 atom 1 (mig-064)", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
  });

  it("get / lastHash are null before any record", () => {
    const s = new SqliteProjectionManifest(db);
    expect(s.get("/x/skill.md")).toBeNull();
    expect(s.lastHash("/x/skill.md")).toBeNull();
  });

  it("record → get returns the entry; lastHash returns the hash", () => {
    const s = new SqliteProjectionManifest(db);
    s.record({ targetPath: "/x/skill.md", lastHash: "h1", writtenAt: timeTextOf("T0"), sourceSpec: "spec-a", category: "skill" });
    const e = must(s.get("/x/skill.md"));
    expect(e.lastHash).toBe("h1");
    expect(e.writtenAt.text).toBe("T0");
    expect(e.sourceSpec).toBe("spec-a");
    expect(e.category).toBe("skill");
    expect(s.lastHash("/x/skill.md")).toBe("h1");
  });

  it("record UPSERTS on target_path — a re-write keeps the LAST hash (record-on-write)", () => {
    const s = new SqliteProjectionManifest(db);
    s.record({ targetPath: "/x/skill.md", lastHash: "h1", writtenAt: timeTextOf("T0") });
    s.record({ targetPath: "/x/skill.md", lastHash: "h2", writtenAt: timeTextOf("T1") });
    expect(s.lastHash("/x/skill.md")).toBe("h2");
    expect(must(s.get("/x/skill.md")).writtenAt.text).toBe("T1");
  });

  it("records are per-target (distinct paths never collide)", () => {
    const s = new SqliteProjectionManifest(db);
    s.record({ targetPath: "/a", lastHash: "ha", writtenAt: timeTextOf("T") });
    s.record({ targetPath: "/b", lastHash: "hb", writtenAt: timeTextOf("T") });
    expect(s.lastHash("/a")).toBe("ha");
    expect(s.lastHash("/b")).toBe("hb");
  });

  it("shares the supplied connection and sees uncommitted changes without losing rollback", () => {
    const other = createFullTestDb();
    const store = new SqliteProjectionManifest(db);
    expect(sqliteConnectionOf(store).sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(store).sharesConnectionWith(other)).toBe(false);
    try {
      expect(() => db.transaction(() => {
        store.record({ targetPath: "/tx", lastHash: "inside", writtenAt: timeTextOf("damaged") });
        expect(store.lastHash("/tx")).toBe("inside");
        throw new Error("rollback probe");
      })()).toThrow("rollback probe");
      expect(store.get("/tx")).toBeNull();
    } finally { other.close(); }
  });

  it("optional fields default to null", () => {
    const s = new SqliteProjectionManifest(db);
    s.record({ targetPath: "/x", lastHash: "h", writtenAt: timeTextOf("T") });
    const e = must(s.get("/x"));
    expect(e.sourceSpec).toBeNull();
    expect(e.category).toBeNull();
  });

  // atom-4b — the BOOT-time whole-table readability probe, distinct from a per-lookup throw. When the
  // whole projection_manifest is unreadable (missing / migration-failed / corrupt), EVERY lastHash
  // lookup throws → EVERY divergent projection classifies operator_conflict → a SILENT protect-ALL
  // degrade. isReadable lets boot detect that systemic case and warn loudly; it NEVER throws.
  it("atom-4b: isReadable probes the whole-table boot state — true when migrated, false when the table is gone (never throws)", () => {
    const s = new SqliteProjectionManifest(db);
    expect(s.isReadable()).toBe(true); // migrated table (mig-064) → readable at boot
    db.exec("DROP TABLE projection_manifest"); // simulate a boot-unreadable manifest
    expect(s.isReadable()).toBe(false); // the systemic case is reported, never thrown
  });
});
