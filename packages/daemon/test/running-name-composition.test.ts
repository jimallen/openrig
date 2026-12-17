import { systemClock } from "../src/adapters/system-clock.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { composeRigInstantiator, composePodRigInstantiator, composeBootstrapOrchestrator } from "../src/adapters/sqlite-running-name-composition.js";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteProjectionManifest } from "../src/adapters/sqlite-projection-manifest.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
import { ExternalInstallExecutor } from "../src/domain/external-install-executor.js";
import { sqliteExternalInstallJournal } from "../src/adapters/sqlite-external-install-journal.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { rigId } from "../src/domain/rig-id.js";
import { stubOf } from "./helpers/tmux-stub.js";

function database(): Database.Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT); CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, status TEXT); INSERT INTO nodes VALUES ('n', 'r')");
  return db;
}

function common(db: Database.Database) {
  const same = (handle: unknown) => handle === db;
  type Rig = Parameters<typeof composeRigInstantiator>[0];
  type Bootstrap = Parameters<typeof composeBootstrapOrchestrator>[0];
  return { db, composedRigRepo: composeRigRepository(db), sessionRegistry: stubOf<Rig["sessionRegistry"]>({ sessionRecords: new SqliteSessionRecords(db) }),
    eventBus: stubOf<Rig["eventBus"]>({ eventLog: new SqliteRigEventLog(db) }), nodeLauncher: stubOf<Rig["nodeLauncher"]>({ sharesConnectionWith: same }),
    preflight: stubOf<Rig["preflight"]>({ sharesConnectionWith: same }), seatEffortReads: new SqliteSeatReader(db),
    projectionManifest: new SqliteProjectionManifest(db), inventory: inventoryOver(db),
    podRepo: new SqlitePodRepository(db),
    bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(db)), runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }),
    installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }), packageInstallService: stubOf<Bootstrap["packageInstallService"]>({ sharesConnectionWith: same }) };
}

describe("running-name service composition", () => {
  it("refuses a pod repository on another connection before materialization can partially commit", () => {
    const db = database(); const foreign = database();
    try {
      const same = common(db); const other = common(foreign);
      expect(() => composePodRigInstantiator(stubOf<Parameters<typeof composePodRigInstantiator>[0]>({ ...same, podRepo: other.podRepo })))
        .toThrow("PodRigInstantiator: podRepo must share the same db handle");
    } finally { foreign.close(); db.close(); }
  });

  it("rejects each foreign registry, event bus and launcher at the Pod composition edge", () => {
    const db = database(); const foreign = database();
    try {
      const same = common(db); const other = common(foreign);
      const rows = [
        { deps: { ...same, sessionRegistry: other.sessionRegistry }, message: "PodRigInstantiator: sessionRegistry must share the same db handle" },
        { deps: { ...same, eventBus: other.eventBus }, message: "PodRigInstantiator: eventBus must share the same db handle" },
        { deps: { ...same, nodeLauncher: other.nodeLauncher }, message: "PodRigInstantiator: nodeLauncher must share the same db handle" },
      ];
      for (const row of rows) expect(() => composePodRigInstantiator(stubOf<Parameters<typeof composePodRigInstantiator>[0]>(row.deps))).toThrow(row.message);
    } finally { foreign.close(); db.close(); }
  });

  it.each(["rig", "pod", "bootstrap"] as const)("%s uses its owner transaction even when given foreign facts", (service) => {
    const db = database(); const foreign = database();
    try {
      const extra = { ...common(db), runningNameFacts: new SqliteRunningNameFacts(foreign, foreign) };
      const facts = service === "rig"
        ? composeRigInstantiator(stubOf<Parameters<typeof composeRigInstantiator>[0]>(extra))["runningNameFacts"]
        : service === "pod"
          ? composePodRigInstantiator(stubOf<Parameters<typeof composePodRigInstantiator>[0]>(extra))["deps"].runningNameFacts
          : composeBootstrapOrchestrator(stubOf<Parameters<typeof composeBootstrapOrchestrator>[0]>(extra))["deps"].runningNameFacts;
      db.transaction(() => {
        db.prepare("INSERT INTO sessions VALUES ('s', 'n', 'running')").run();
        expect(facts.countStoredRunningSessions(rigId("r"))).toBe(1);
        expect(extra.runningNameFacts.countStoredRunningSessions(rigId("r"))).toBe(0);
      })();
    } finally { foreign.close(); db.close(); }
  });
});
