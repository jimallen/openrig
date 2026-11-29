import { StartupStoreMismatchError } from "../src/domain/startup-store-mismatch.js";
import { expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

it.each(["startupRecords", "rigNames"] as const)("rejects foreign %s while accepting local readers", (field) => {
  const db = createFullTestDb();
  const other = createFullTestDb();
  try {
    const setup = createTestApp(db);
    const local = testSeatStartupPorts(db);
    const foreign = testSeatStartupPorts(other);
    const compose = (ports: typeof local) => createRestoreCheckService(
      setup.rigRepo, new SqliteSessionRecords(db), inventoryOver(db), setup.snapshotRepo,
      new SqliteRigEventLog(db), undefined, { runtimeAdapters: {}, ...ports },
    );
    expect(() => compose(local)).not.toThrow();
    expect(() => compose({ ...local, [field]: foreign[field] })).toThrow(`${field} must share the same db handle`);
    expect(() => compose({ ...local, [field]: foreign[field] })).toThrow(StartupStoreMismatchError);
  } finally { db.close(); other.close(); }
});
