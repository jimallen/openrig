import { describe, expect, it } from "vitest";
import { createApp } from "../src/server.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

describe("rig instantiation connection", () => {
  it("refuses an instantiator even when its package repository shares its foreign connection", () => {
    const db = createFullTestDb();
    const foreignDb = createFullTestDb();
    try {
      const local = createTestApp(db);
      const foreign = createTestApp(foreignDb);
      expect(sqliteConnectionOf(foreign.appDependencies.packageRepo).sharesConnectionWith(foreign.appDependencies.rigInstantiator.db)).toBe(true);
      expect(() => createApp({ ...local.appDependencies,
        rigInstantiator: foreign.appDependencies.rigInstantiator,
        packageRepo: foreign.appDependencies.packageRepo,
      })).toThrow("createApp: rigInstantiator must share the same db handle");
    } finally {
      db.close();
      foreignDb.close();
    }
  });
});
