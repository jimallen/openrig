// workspaces-8m9et: PodRigInstantiator.materialize, materializeStructured, and
// materializeValidatedSpec fail fast with rig_archived when targeting an archived rig,
// before schema validation, rigPreflight, or seat admission run.
import { describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { archivedRigRefusal } from "../src/domain/archived-rig.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import type { AdmitNewSeats } from "../src/domain/rigspec-instantiator.js";

const RIG_ROOT = existingRigRoot("archived-target-rig");

const FAILING_PREFLIGHT_YAML = `
version: "0.2"
name: target-rig
pods:
  - id: extra
    label: Extra
    members:
      - id: scout
        agent_ref: local:agents/does-not-exist
        profile: default
        runtime: claude-code
        cwd: /nonexistent-8m9et-cwd
    edges: []
edges: []
`;

const FAILING_PREFLIGHT_STRUCTURED = {
  version: "0.2",
  name: "target-rig",
  pods: [
    {
      id: "extra",
      label: "Extra",
      members: [
        {
          id: "scout",
          agent_ref: "local:agents/does-not-exist",
          profile: "default",
          runtime: "claude-code",
          cwd: "/nonexistent-8m9et-cwd",
        },
      ],
      edges: [],
    },
  ],
  edges: [],
};

const VALID_TERMINAL_YAML = `
version: "0.2"
name: target-rig
pods:
  - id: extra
    label: Extra
    members:
      - id: shell
        agent_ref: builtin:terminal
        profile: none
        runtime: terminal
        cwd: /tmp
    edges: []
edges: []
`;

const VALID_TERMINAL_STRUCTURED = {
  version: "0.2",
  name: "target-rig",
  pods: [
    {
      id: "extra",
      label: "Extra",
      members: [
        {
          id: "shell",
          agent_ref: "builtin:terminal",
          profile: "none",
          runtime: "terminal",
          cwd: "/tmp",
        },
      ],
      edges: [],
    },
  ],
  edges: [],
};

const INVALID_SCHEMA_YAML = `
version: "0.2"
name: target-rig
pods: []
edges: []
`;

const INVALID_SCHEMA_STRUCTURED = {
  version: "0.2",
  name: "target-rig",
  pods: [],
  edges: [],
};

describe("workspaces-8m9et: materialize into an archived rig fails fast with rig_archived", () => {
  it("materialize short-circuits with rig_archived before schema validation, preflight, and admission", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const rigRecords = new SqliteRigRepositoryRecords(db);
      const liveRig = setup.rigRepo.createRig("live-control");
      const archivedRig = setup.rigRepo.createRig("archived-target");
      rigRecords.archiveRig(archivedRig.id);

      const expected = archivedRigRefusal(setup.rigRepo, archivedRig.id);
      if (!expected) throw new Error("expected archivedRigRefusal for archived fixture");

      // Control: on a live rig the exact same failing-preflight spec returns preflight_failed
      const liveControl = await setup.podInstantiator.materialize(FAILING_PREFLIGHT_YAML, RIG_ROOT, {
        targetRigId: liveRig.id,
      });
      expect(liveControl.ok).toBe(false);
      if (!liveControl.ok) expect(liveControl.code).toBe("preflight_failed");

      const admitSpy = vi.fn<AdmitNewSeats>(() =>
        Promise.resolve({ admitted: false, code: "task_required", message: "no task" }),
      );

      // 1. Archived target + failing preflight -> rig_archived (NOT preflight_failed)
      const preflightRes = await setup.podInstantiator.materialize(FAILING_PREFLIGHT_YAML, RIG_ROOT, {
        targetRigId: archivedRig.id,
        admitSeats: admitSpy,
      });
      expect(preflightRes).toEqual({ ok: false, ...expected });
      expect(admitSpy).not.toHaveBeenCalled();

      // 2. Archived target + passing preflight + failing admission -> rig_archived (NOT task_required)
      const admissionRes = await setup.podInstantiator.materialize(VALID_TERMINAL_YAML, "/tmp", {
        targetRigId: archivedRig.id,
        admitSeats: admitSpy,
      });
      expect(admissionRes).toEqual({ ok: false, ...expected });
      expect(admitSpy).not.toHaveBeenCalled();

      // 3. Archived target + invalid schema -> rig_archived (NOT validation_failed)
      const schemaRes = await setup.podInstantiator.materialize(INVALID_SCHEMA_YAML, RIG_ROOT, {
        targetRigId: archivedRig.id,
      });
      expect(schemaRes).toEqual({ ok: false, ...expected });

      // 4. Non-existent target still returns target_rig_not_found
      const missingId = mintRigId("01H000000000000000MISSING1");
      const missingRes = await setup.podInstantiator.materialize(VALID_TERMINAL_YAML, "/tmp", {
        targetRigId: missingId,
      });
      expect(missingRes).toEqual({ ok: false, code: "target_rig_not_found", message: `Rig "${missingId}" not found` });

      expect(new SqlitePodRepository(db).getPodsForRig(archivedRig.id)).toEqual([]);
      expect(setup.rigRepo.getRig(archivedRig.id)?.nodes).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("materializeStructured short-circuits with rig_archived before schema validation, preflight, and admission", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const rigRecords = new SqliteRigRepositoryRecords(db);
      const liveRig = setup.rigRepo.createRig("live-structured-control");
      const archivedRig = setup.rigRepo.createRig("archived-structured-target");
      rigRecords.archiveRig(archivedRig.id);

      const expected = archivedRigRefusal(setup.rigRepo, archivedRig.id);
      if (!expected) throw new Error("expected archivedRigRefusal for archived fixture");

      // Control: live rig hits preflight_failed on the same structured payload
      const liveControl = await setup.podInstantiator.materializeStructured(FAILING_PREFLIGHT_STRUCTURED, RIG_ROOT, {
        targetRigId: liveRig.id,
      });
      expect(liveControl.ok).toBe(false);
      if (!liveControl.ok) expect(liveControl.code).toBe("preflight_failed");

      const admitSpy = vi.fn<AdmitNewSeats>(() =>
        Promise.resolve({ admitted: false, code: "task_required", message: "no task" }),
      );

      // 1. Archived target + failing preflight -> rig_archived
      const preflightRes = await setup.podInstantiator.materializeStructured(FAILING_PREFLIGHT_STRUCTURED, RIG_ROOT, {
        targetRigId: archivedRig.id,
        admitSeats: admitSpy,
      });
      expect(preflightRes).toEqual({ ok: false, ...expected });
      expect(admitSpy).not.toHaveBeenCalled();

      // 2. Archived target + passing preflight + failing admission -> rig_archived
      const admissionRes = await setup.podInstantiator.materializeStructured(VALID_TERMINAL_STRUCTURED, "/tmp", {
        targetRigId: archivedRig.id,
        admitSeats: admitSpy,
      });
      expect(admissionRes).toEqual({ ok: false, ...expected });
      expect(admitSpy).not.toHaveBeenCalled();

      // 3. Archived target + invalid schema -> rig_archived
      const schemaRes = await setup.podInstantiator.materializeStructured(INVALID_SCHEMA_STRUCTURED, RIG_ROOT, {
        targetRigId: archivedRig.id,
      });
      expect(schemaRes).toEqual({ ok: false, ...expected });

      expect(new SqlitePodRepository(db).getPodsForRig(archivedRig.id)).toEqual([]);
      expect(setup.rigRepo.getRig(archivedRig.id)?.nodes).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("materializeValidatedSpec short-circuits with rig_archived before task_required on an archived target", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const rigRecords = new SqliteRigRepositoryRecords(db);
      const archivedRig = setup.rigRepo.createRig("archived-core-target");
      rigRecords.archiveRig(archivedRig.id);

      const expected = archivedRigRefusal(setup.rigRepo, archivedRig.id);
      if (!expected) throw new Error("expected archivedRigRefusal for archived fixture");

      const normalized = RigSpecSchema.normalize(VALID_TERMINAL_STRUCTURED);
      const res = await setup.podInstantiator.materializeValidatedSpec(normalized, "/tmp", [], {
        targetRigId: archivedRig.id,
      });
      expect(res).toEqual({ ok: false, ...expected });
      expect(new SqlitePodRepository(db).getPodsForRig(archivedRig.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("POST /api/rigs/import/materialize returns 409 rig_archived (not preflight_failed or task_required) for an archived target", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const rigRecords = new SqliteRigRepositoryRecords(db);
      const archivedRig = setup.rigRepo.createRig("archived-route-target");
      rigRecords.archiveRig(archivedRig.id);

      const expected = archivedRigRefusal(setup.rigRepo, archivedRig.id);
      if (!expected) throw new Error("expected archivedRigRefusal for archived fixture");

      const res = await setup.app.request("/api/rigs/import/materialize", {
        method: "POST",
        headers: {
          "Content-Type": "text/yaml",
          "X-Rig-Root": RIG_ROOT,
          "X-Target-Rig-Id": archivedRig.id,
        },
        body: FAILING_PREFLIGHT_YAML,
      });
      expect(res.status).toBe(409);
      const body: unknown = await res.json();
      expect(body).toEqual({ ok: false, ...expected });
    } finally {
      db.close();
    }
  });
});
