import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { ServiceOrchestrator } from "../src/domain/service-orchestrator.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { decideServicesProjectTeardown, type ServicesGeneration } from "../src/domain/services-project-successor.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";

// workspaces-43k2.4.4: which live generation still needs a Compose project, so a teardown keeps it.
describe("services teardown keeps a project a live successor generation still uses", () => {
  let db: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); });
  afterEach(() => db.close());

  function world() {
    const rigRepo = composeRigRepository(db).repository;
    const commands: string[] = [];
    const orchestrator = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      rigRepo,
      composeAdapter: new ComposeServicesAdapter((command) => { commands.push(command); return Promise.resolve(""); }),
    });
    const generation = (name: string, createdAt: string, projectName = "shared-project") => {
      const rig = rigRepo.createRig(name);
      db.prepare("UPDATE rigs SET created_at = ? WHERE id = ?").run(createdAt, rig.id);
      rigRepo.setServicesRecord(rig.id, {
        kind: "compose",
        specJson: JSON.stringify({ kind: "compose", downPolicy: "down" }),
        rigRoot: "/fixture",
        composeFile: "compose.yaml",
        projectName,
      });
      return rig;
    };
    const downs = () => commands.filter((command) => command.includes(" down"));
    return { rigRepo, orchestrator, generation, downs };
  }

  it("an older generation unarchived beside its live successor keeps the successor's project", async () => {
    const { rigRepo, orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    const newer = generation("demo", "2026-01-02 00:00:00");
    expect(rigRepo.archiveRig(older.id)).toBe(true);
    expect(rigRepo.unarchiveRig(older.id)).toBe(true);

    const result = await orchestrator.teardown(older.id);

    expect(result).toEqual({ ok: true, kept: `kept project shared-project: still used by rig demo (${newer.id})` });
    expect(downs()).toEqual([]);
  });

  it("generations created in the same second are ordered by creation, so the older one still keeps the project", async () => {
    const { rigRepo, orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    const newer = generation("demo", "2026-01-01 00:00:00");
    expect(rigRepo.archiveRig(older.id)).toBe(true);
    expect(rigRepo.unarchiveRig(older.id)).toBe(true);

    const result = await orchestrator.teardown(older.id);

    expect(result).toEqual({ ok: true, kept: `kept project shared-project: still used by rig demo (${newer.id})` });
    expect(downs()).toEqual([]);
  });

  it("when the archive state cannot be read the teardown stops and leaves the project running", async () => {
    const { rigRepo, orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    generation("demo", "2026-01-02 00:00:00");
    expect(rigRepo.archiveRig(older.id)).toBe(true);
    db.exec("DROP INDEX idx_rigs_archived; ALTER TABLE rigs DROP COLUMN archived_at;");

    const result = await orchestrator.teardown(older.id, { policyOverride: "down_and_volumes" });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: "services_successor_unreadable" });
    expect(!result.ok && result.error).toContain("shared-project");
    expect(downs()).toEqual([]);
  });

  // R1 (verify-sec F1): a stored time no reading parses is unreadable, never a fact. An empty archive time read as "archived", and an
  // empty creation time sorted first, so a malformed successor row let the teardown run compose down.
  it.each([
    ["an empty archive time", "archived_at", ""],
    ["an archive time no reading parses", "archived_at", "yesterday"],
    ["an empty creation time", "created_at", ""],
    ["a creation time no reading parses", "created_at", "2026-13-45 99:99:99"],
  ])("a successor with %s is unreadable: the teardown stops and leaves the project running", async (_label, column, value) => {
    const { orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    const newer = generation("demo", "2026-01-02 00:00:00");
    db.prepare(`UPDATE rigs SET ${column} = ? WHERE id = ?`).run(value, newer.id);

    const result = await orchestrator.teardown(older.id, { policyOverride: "down_and_volumes" });

    expect(result).toMatchObject({ ok: false, code: "services_successor_unreadable" });
    expect(!result.ok && result.error).toContain(`rig ${newer.id} has a ${column} no reading parses`);
    expect(downs()).toEqual([]);
  });

  it("the torn-down rig's own unreadable creation time stops the teardown", async () => {
    const { orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    generation("demo", "2026-01-02 00:00:00");
    db.prepare("UPDATE rigs SET created_at = '' WHERE id = ?").run(older.id);

    expect(await orchestrator.teardown(older.id)).toMatchObject({ ok: false, code: "services_successor_unreadable" });
    expect(downs()).toEqual([]);
  });

  it("generations are ordered by the moment, not the text, when their times are spelled differently", async () => {
    const { orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-02T00:00:00.000Z");
    const newer = generation("demo", "2026-01-02 01:00:00");

    expect(await orchestrator.teardown(older.id)).toEqual({ ok: true, kept: `kept project shared-project: still used by rig demo (${newer.id})` });
    expect(downs()).toEqual([]);
  });

  it("the creation moment decides which generation is newer, not the order the rows were inserted", async () => {
    const { orchestrator, generation, downs } = world();
    const newer = generation("demo", "2026-01-02 00:00:00");
    const older = generation("demo", "2026-01-01 00:00:00");

    expect(await orchestrator.teardown(older.id)).toEqual({ ok: true, kept: `kept project shared-project: still used by rig demo (${newer.id})` });
    expect(downs()).toEqual([]);
  });

  it("control: an unreadable time on a rig that does not use the project changes nothing", async () => {
    const { orchestrator, generation, downs } = world();
    const only = generation("demo", "2026-01-01 00:00:00");
    const elsewhere = generation("demo", "2026-01-02 00:00:00", "other-project");
    db.prepare("UPDATE rigs SET created_at = '', archived_at = 'yesterday' WHERE id = ?").run(elsewhere.id);

    expect(await orchestrator.teardown(only.id)).toEqual({ ok: true });
    expect(downs()).toHaveLength(1);
  });

  it("control: an archived generation keeps the project its live successor uses", async () => {
    const { rigRepo, orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    const newer = generation("demo", "2026-01-02 00:00:00");
    expect(rigRepo.archiveRig(older.id)).toBe(true);

    expect(await orchestrator.teardown(older.id)).toEqual({ ok: true, kept: `kept project shared-project: still used by rig demo (${newer.id})` });
    expect(downs()).toEqual([]);
  });

  it("control: an archived later generation keeps the project an older live generation uses", async () => {
    const { rigRepo, orchestrator, generation, downs } = world();
    const live = generation("demo", "2026-01-01 00:00:00");
    const archived = generation("demo", "2026-01-02 00:00:00");
    expect(rigRepo.archiveRig(archived.id)).toBe(true);

    expect(await orchestrator.teardown(archived.id)).toEqual({ ok: true, kept: `kept project shared-project: still used by rig demo (${live.id})` });
    expect(downs()).toEqual([]);
  });

  it("control: the newest live generation tears its project down even when an older generation is unarchived", async () => {
    const { rigRepo, orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    const newer = generation("demo", "2026-01-02 00:00:00");
    expect(rigRepo.archiveRig(older.id)).toBe(true);
    expect(rigRepo.unarchiveRig(older.id)).toBe(true);

    expect(await orchestrator.teardown(newer.id)).toEqual({ ok: true });
    expect(downs()).toHaveLength(1);
    expect(downs()[0]).toContain("-p 'shared-project'");
  });

  it("control: archived generations and other projects keep nothing", async () => {
    const { rigRepo, orchestrator, generation, downs } = world();
    const older = generation("demo", "2026-01-01 00:00:00");
    const archivedToo = generation("demo", "2026-01-02 00:00:00");
    generation("demo", "2026-01-03 00:00:00", "other-project");
    generation("other-name", "2026-01-04 00:00:00", "elsewhere");
    expect(rigRepo.archiveRig(older.id)).toBe(true);
    expect(rigRepo.archiveRig(archivedToo.id)).toBe(true);

    expect(await orchestrator.teardown(older.id)).toEqual({ ok: true });
    expect(downs()).toHaveLength(1);
  });

  it("control: a rig with no other generation tears its project down", async () => {
    const { orchestrator, generation, downs } = world();
    const lone = generation("lone", "2026-01-01 00:00:00", "lone-project");

    expect(await orchestrator.teardown(lone.id)).toEqual({ ok: true });
    expect(downs()).toHaveLength(1);
  });
});

describe("decideServicesProjectTeardown (the domain rule)", () => {
  const gen = (id: string, creationOrder: number, archived = false, name = "demo"): ServicesGeneration =>
    ({ id: mintRigId(id), name, archived, creationOrder });
  const target = gen("01TARGET00000000000000000T", 5);

  it("tears down when no other rig uses the project", () => {
    expect(decideServicesProjectTeardown({ kind: "read", target, others: [] })).toEqual({ kind: "tear_down" });
  });

  it("passes an unreadable read through and decides nothing", () => {
    expect(decideServicesProjectTeardown({ kind: "unreadable", reason: "fixture" })).toEqual({ kind: "unreadable", reason: "fixture" });
  });

  it("names the newest of several live successors", () => {
    const a = gen("01AAAAAAAAAAAAAAAAAAAAAAAA", 7);
    const b = gen("01BBBBBBBBBBBBBBBBBBBBBBBB", 9);
    const c = gen("01CCCCCCCCCCCCCCCCCCCCCCCC", 8);
    expect(decideServicesProjectTeardown({ kind: "read", target, others: [a, b, c] }))
      .toEqual({ kind: "keep", successor: { id: b.id, name: "demo" } });
  });

  it("an older live generation does not supersede a live target, but does supersede an archived one", () => {
    const older = gen("01OLDER0000000000000000000", 2);
    expect(decideServicesProjectTeardown({ kind: "read", target, others: [older] })).toEqual({ kind: "tear_down" });
    expect(decideServicesProjectTeardown({ kind: "read", target: { ...target, archived: true }, others: [older] }))
      .toEqual({ kind: "keep", successor: { id: older.id, name: "demo" } });
  });

  it("a newer generation that is archived, or carries another rig name, supersedes nothing", () => {
    const archived = gen("01ARCHIVED0000000000000000", 9, true);
    const otherName = gen("01OTHERNAME000000000000000", 9, false, "other");
    expect(decideServicesProjectTeardown({ kind: "read", target, others: [archived, otherName] })).toEqual({ kind: "tear_down" });
  });

  it("the target's own row among the others never keeps the project", () => {
    expect(decideServicesProjectTeardown({ kind: "read", target, others: [{ ...target, creationOrder: 99 }] })).toEqual({ kind: "tear_down" });
  });
});

describe("SqliteRigRepositoryRecords.readServicesProjectUsers (the adapter reports, never decides)", () => {
  it("reports every rig naming the project with its archive state and creation order, the target apart", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const records = new SqliteRigRepositoryRecords(db);
      const rigRepo = composeRigRepository(db).repository;
      const services = (projectName: string) => ({ kind: "compose" as const, specJson: "{}", rigRoot: "/fixture", composeFile: "compose.yaml", projectName });
      const first = rigRepo.createRig("demo");
      const second = rigRepo.createRig("other");
      const third = rigRepo.createRig("demo");
      for (const rig of [first, second, third]) db.prepare("UPDATE rigs SET created_at = ? WHERE id = ?").run("2026-01-01 00:00:00", rig.id);
      rigRepo.setServicesRecord(first.id, services("p"));
      rigRepo.setServicesRecord(second.id, services("p"));
      rigRepo.setServicesRecord(third.id, services("elsewhere"));
      expect(rigRepo.archiveRig(second.id)).toBe(true);

      const read = records.readServicesProjectUsers(first.id, "p");
      expect(read).toEqual({
        kind: "read",
        target: { id: first.id, name: "demo", archived: false, creationOrder: 1 },
        others: [{ id: second.id, name: "other", archived: true, creationOrder: 2 }],
      });
    } finally { db.close(); }
  });

  it("is unreadable when the rig has no record", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      expect(new SqliteRigRepositoryRecords(db).readServicesProjectUsers(mintRigId("01MISSING00000000000000000"), "p"))
        .toEqual({ kind: "unreadable", reason: "no rig record for 01MISSING00000000000000000" });
    } finally { db.close(); }
  });

  it("is unreadable when the query itself fails", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    const records = new SqliteRigRepositoryRecords(db);
    const rig = composeRigRepository(db).repository.createRig("demo");
    db.exec("DROP TABLE rig_services");
    try {
      const read = records.readServicesProjectUsers(rig.id, "p");
      expect(read.kind).toBe("unreadable");
      expect(read.kind === "unreadable" && read.reason).toContain("rig_services");
    } finally { db.close(); }
  });

  it("reports the missing archived_at column explicitly from the schema probe (L574 A2)", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const records = new SqliteRigRepositoryRecords(db);
      const rig = composeRigRepository(db).repository.createRig("demo");
      db.exec("DROP INDEX idx_rigs_archived; ALTER TABLE rigs DROP COLUMN archived_at;");
      expect(records.readServicesProjectUsers(rig.id, "p")).toEqual({
        kind: "unreadable",
        reason: "the rigs table has no archived_at column",
      });
    } finally { db.close(); }
  });

  it("reads the target rig by id even when the target has no rig_services row for the queried project (L574 A6)", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const records = new SqliteRigRepositoryRecords(db);
      const rigRepo = composeRigRepository(db).repository;
      const target = rigRepo.createRig("demo");
      const other = rigRepo.createRig("demo");
      db.prepare("UPDATE rigs SET created_at = ? WHERE id = ?").run("2026-01-01 00:00:00", target.id);
      db.prepare("UPDATE rigs SET created_at = ? WHERE id = ?").run("2026-01-02 00:00:00", other.id);
      rigRepo.setServicesRecord(other.id, { kind: "compose", specJson: "{}", rigRoot: "/fixture", composeFile: "compose.yaml", projectName: "queried-project" });

      expect(records.readServicesProjectUsers(target.id, "queried-project")).toEqual({
        kind: "read",
        target: { id: target.id, name: "demo", archived: false, creationOrder: 1 },
        others: [{ id: other.id, name: "demo", archived: false, creationOrder: 2 }],
      });
    } finally { db.close(); }
  });
});
