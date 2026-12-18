import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// PL-007 Workspace Primitive v0 — whoami workspace block tests.
//
// Pins:
//   - whoami returns workspace block populated when rig has workspace
//     declared via setRigWorkspace
//   - whoami returns workspace=null when rig has no workspace
//   - back-compat: legacy fixture without migration 038 returns null
//   - per-node workspace.activeRepo resolves from cwd against repos[]

import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { describe, it, expect, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { snapshotsSchema } from "../src/db/migrations/004_snapshots.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { podNamespaceSchema } from "../src/db/migrations/017_pod_namespace.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { workspacePrimitiveSchema } from "../src/db/migrations/038_workspace_primitive.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { WhoamiService } from "../src/domain/whoami-service.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";

let db: Database.Database;
let rigRepo: RigRepository;
let whoami: WhoamiService;

function makeFixture(withWorkspaceMigration: boolean): void {
  db = createDb();
  const migs = [
    coreSchema,
    bindingsSessionsSchema,
    eventsSchema,
    snapshotsSchema,
    checkpointsSchema,
    resumeMetadataSchema,
    nodeSpecFieldsSchema,
    agentspecRebootSchema,
    podNamespaceSchema,
    externalCliAttachmentSchema,
  ];
  if (withWorkspaceMigration) migs.push(workspacePrimitiveSchema);
  migrate(db, migs);
  rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), enabled: false, transcriptsRoot: "/tmp", rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
  whoami = new WhoamiService({ sessionNames: new SqliteSessionNameLookup(db), env: {}, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db) });
}

beforeEach(() => { makeFixture(true); });

describe("whoami workspace block (PL-007)", () => {
  it("returns workspace block when rig has workspace declared", () => {
    const rig = rigRepo.createRig("alpha-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/Users/op/hub/main/sub" });
    new SqliteRigRepositoryRecords(db).setRigWorkspace(rig.id, {
      workspaceRoot: "/Users/op/hub",
      repos: [
        { name: "main", path: "/Users/op/hub/main", kind: "project" },
      ],
      defaultRepo: "main",
      knowledgeRoot: "/Users/op/knowledge",
    });

    const result = whoami.resolve({ nodeId: node.id });
    expect(result).not.toBeNull();
    expect(result?.workspace).toBeDefined();
    expect(result?.workspace?.workspaceRoot).toBe("/Users/op/hub");
    expect(result?.workspace?.activeRepo).toBe("main");
    expect(result?.workspace?.knowledgeKind).toBe("knowledge");
  });

  it("honors caller-supplied target repo override for CLI-scoped whoami", () => {
    const rig = rigRepo.createRig("alpha-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/Users/op/hub/main/sub" });
    new SqliteRigRepositoryRecords(db).setRigWorkspace(rig.id, {
      workspaceRoot: "/Users/op/hub",
      repos: [
        { name: "main", path: "/Users/op/hub/main", kind: "project" },
        { name: "internal", path: "/Users/op/hub/internal", kind: "project" },
      ],
      defaultRepo: "main",
    });

    const result = whoami.resolve({ nodeId: node.id, targetRepoOverride: "internal" });
    expect(result?.workspace?.activeRepo).toBe("internal");
  });

  it("returns workspace=null when rig has no workspace declared", () => {
    const rig = rigRepo.createRig("plain-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/x" });

    const result = whoami.resolve({ nodeId: node.id });
    expect(result?.workspace).toBeNull();
  });

  it("back-compat: legacy fixture without migration 038 surfaces workspace=null (no throws)", () => {
    makeFixture(false);
    const rig = rigRepo.createRig("legacy-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/x" });
    // setRigWorkspace is a no-op when column absent
    new SqliteRigRepositoryRecords(db).setRigWorkspace(rig.id, {
      workspaceRoot: "/Users/op/hub",
      repos: [{ name: "main", path: "/Users/op/hub/main", kind: "project" }],
    });

    const result = whoami.resolve({ nodeId: node.id });
    expect(result?.workspace).toBeNull();
  });
});
