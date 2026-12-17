import { systemClock } from "../src/adapters/system-clock.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { ServiceOrchestrator } from "../src/domain/service-orchestrator.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";

describe("service teardown receipts", () => {
  let db: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); });
  afterEach(() => db.close());

  async function teardown(status: "running" | "exited", failure: boolean) {
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("service-fixture");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"));
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@service-fixture"));
    forceSessionStatus(sessionRegistry, session.id, status);
    rigRepo.setServicesRecord(rig.id, { kind: "compose", rigRoot: "/fixture", composeFile: "compose.yml", specJson: JSON.stringify({ kind: "compose", downPolicy: "down" }), latestReceiptJson: "old-service-receipt" });
    const commands: string[] = [];
    const composeAdapter = new ComposeServicesAdapter((command) => {
      commands.push(command);
      if (failure) return Promise.reject(new Error("fixture Docker engine unavailable"));
      return Promise.resolve("");
    });
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
      snapshotRepo: new SqliteSnapshotRepository(db), checkpointStore: new SqliteCheckpointStore(db), continuityStates: new SqliteContinuityStates(db) });
    const orchestrator = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture,
      tmuxAdapter: new TmuxAdapter(() => Promise.resolve("")),
      serviceOrchestrator: new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo, composeAdapter }) });
    const result = await orchestrator.teardown(rig.id);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain(" down 2>&1");
    expect(result.alreadyStopped).toBe(status === "exited");
    expect(result.sessionsKilled).toBe(status === "running" ? 1 : 0);
    expect(sessionRegistry.getSessionsForRig(rig.id).find((entry) => entry.id === session.id)?.status).toBe("exited");
    expect(rigRepo.getRig(rig.id)).not.toBeNull();
    return { result, record: rigRepo.getServicesRecord(rig.id) };
  }

  it.each(["running", "exited"] as const)("reports a returned Compose failure for a %s rig", async (status) => {
    const { result, record } = await teardown(status, true);
    expect(result.errors).toEqual(["Service teardown warning: fixture Docker engine unavailable"]);
    expect(record?.latestReceiptJson).toBe("old-service-receipt");
  });

  it.each(["running", "exited"] as const)("keeps successful Compose teardown quiet for a %s rig", async (status) => {
    const { result, record } = await teardown(status, false);
    expect(result.errors).toEqual([]);
    expect(record?.latestReceiptJson).toBeNull();
  });
});
