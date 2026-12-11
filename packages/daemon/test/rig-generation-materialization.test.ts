import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigMaterializationStore } from "../src/adapters/sqlite-rig-materialization-store.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { workspacePrimitiveSchema } from "../src/db/migrations/038_workspace_primitive.js";

const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of open.splice(0)) db.close(); });
function world() {
  const db = createFullTestDb(); open.push(db);
  const composedRigRepo = composeRigRepository(db);
  const rigs = composedRigRepo.repository;
  const existing = rigs.createRig("generation");
  const store = new SqliteRigMaterializationStore(db, composedRigRepo, new SqliteRigRecords(db, composedRigRepo));
  migrate(db, [workspacePrimitiveSchema]);
  return { db, rigs, existing, store };
}

describe("atomic creation of a rig generation", () => {
  it("refuses a generation set that changed before the transaction", () => {
    const { rigs, existing, store } = world();
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [], archive: [existing.id], stillStopped: () => true } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
  });

  it("refuses a previously stopped generation that became running", () => {
    const { rigs, existing, store } = world();
    const stopped = vi.fn(() => false);
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: stopped } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(stopped).toHaveBeenCalledWith(existing.id);
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
  });

  it("restores an earlier archive if a later generation becomes running", () => {
    const { rigs, existing, store } = world();
    const later = rigs.createRig("generation");
    const stopped = vi.fn((id: typeof existing.id) => id !== later.id);
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [existing.id, later.id], archive: [existing.id, later.id], stillStopped: stopped } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(stopped.mock.calls.map(([id]) => id)).toEqual([existing.id, later.id]);
    expect(new Set(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id))).toEqual(new Set([existing.id, later.id]));
  });

  it("refuses when a generation cannot be archived", () => {
    const { rigs, existing, store } = world();
    vi.spyOn(rigs, "archiveRig").mockReturnValue(false);
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: () => true } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
  });

  it("rolls back earlier archives and the new rig when recording its source fails", () => {
    const { rigs, existing, store } = world();
    vi.spyOn(rigs, "setRigSpecSource").mockImplementation(() => { throw new Error("source-write-fault"); });
    expect(() => store.createRigGeneration({ name: "generation", specSourcePath: "/spec/rig.yaml", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: () => true } })).toThrow("source-write-fault");
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
    expect(rigs.findRigsByName("generation")).toHaveLength(1);
  });

  it("archives only the confirmed prior generation and records the new source", () => {
    const { rigs, existing, store } = world();
    const stopped = vi.fn(() => true);
    const result = store.createRigGeneration({ name: "generation", specSourcePath: "/spec/rig.yaml", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: stopped } });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected generation created");
    expect(stopped).toHaveBeenCalledWith(existing.id);
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([result.rig.id]);
    expect(rigs.getRigSpecSource(result.rig.id)).toBe("/spec/rig.yaml");
  });

  it("persists all rig-row metadata atomically with generation creation and rolls back on fault (workspaces-7wzh)", () => {
    const { db, rigs, existing, store } = world();
    const workspace = { workspaceRoot: "/ws", repos: [{ name: "main", path: "/ws", kind: "project" as const }] };
    const rigPolicy = {
      ref: "policies/custom.md",
      declaringDir: "/spec",
      attachment: { ok: true as const, value: { ref: "policies/custom.md", origin: "custom" as const, resolvedTarget: "/spec/policies/custom.md", declaringDir: "/spec", launchPosture: "auto" as const, contentResolved: true } },
    };
    const result = store.createRigGeneration({
      name: "generation",
      specSourcePath: "/spec/rig.yaml",
      nonInterruptive: true,
      questionAutoAnswerMinutes: 5,
      workspace,
      managedBlocks: { "claude-code": "CLAUDE.local.md", codex: "seat_home", pi: "seat_home" },
      rigPolicy,
      replacing: { expected: [existing.id], archive: [existing.id], stillStopped: () => true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected generation created");
    expect(rigs.getRigNonInterruptive(result.rig.id)).toBe(true);
    expect(rigs.getRigQuestionAutoAnswerMinutes(result.rig.id)).toBe(5);
    expect(rigs.getRigWorkspace(result.rig.id)).toEqual(workspace);
    expect(rigs.getRigClaudeManagedBlockFile(result.rig.id)).toBe("CLAUDE.local.md");
    expect(rigs.getRigManagedBlockDestination(result.rig.id, "codex")).toBe("seat_home");
    expect(rigs.getRigManagedBlockDestination(result.rig.id, "pi")).toBe("seat_home");
    expect(rigs.getRigPermissionPolicy(result.rig.id)).toBe("policies/custom.md");
    expect(rigs.getRigPolicyProvenance(result.rig.id)).toEqual({
      origin: "custom", resolvedTarget: "/spec/policies/custom.md", declaringDir: "/spec", launchPosture: "auto", rigRef: "policies/custom.md",
    });

    db.exec("CREATE TRIGGER fail_prov BEFORE UPDATE OF rig_policy_launch_posture ON rigs WHEN NEW.rig_policy_launch_posture IS NOT NULL BEGIN SELECT RAISE(ABORT, 'prov-fault'); END;");
    expect(() => store.createRigGeneration({
      name: "generation",
      nonInterruptive: true,
      questionAutoAnswerMinutes: 5,
      workspace,
      managedBlocks: { "claude-code": "CLAUDE.local.md", codex: "seat_home", pi: "seat_home" },
      rigPolicy,
      replacing: { expected: [result.rig.id], archive: [result.rig.id], stillStopped: () => true },
    })).toThrow("prov-fault");
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([result.rig.id]);
    expect(rigs.findRigsByName("generation")).toHaveLength(2);
  });
});
