import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { composeRigInstantiator, composePodRigInstantiator, composeBootstrapOrchestrator } from "../src/adapters/sqlite-running-name-composition.js";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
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
  type Pod = Parameters<typeof composePodRigInstantiator>[0];
  type Bootstrap = Parameters<typeof composeBootstrapOrchestrator>[0];
  return { db, composedRigRepo: composeRigRepository(db), rigRepo: stubOf<Rig["rigRepo"]>({ sharesConnectionWith: same }), sessionRegistry: stubOf<Rig["sessionRegistry"]>({ db }),
    eventBus: stubOf<Rig["eventBus"]>({ db }), nodeLauncher: stubOf<Rig["nodeLauncher"]>({ db }),
    preflight: stubOf<Rig["preflight"]>({ sharesConnectionWith: same }), seatEffortReads: stubOf<Pod["seatEffortReads"]>({ sharesConnectionWith: same }),
    projectionManifest: stubOf<Pod["projectionManifest"]>({ sharesConnectionWith: same }), inventory: stubOf<Pod["inventory"]>({ sharesConnectionWith: same }),
    bootstrapRepo: stubOf<Bootstrap["bootstrapRepo"]>({ db }), runtimeVerifier: stubOf<Bootstrap["runtimeVerifier"]>({ sharesConnectionWith: same }),
    installExecutor: stubOf<Bootstrap["installExecutor"]>({ db }), packageInstallService: stubOf<Bootstrap["packageInstallService"]>({ sharesConnectionWith: same }) };
}

describe("running-name service composition", () => {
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
