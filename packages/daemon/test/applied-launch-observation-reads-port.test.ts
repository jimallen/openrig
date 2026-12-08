// workspaces-yn3o.1 N1: the seat services depend on the AppliedLaunchObservationReads port, never on SqliteAppliedLaunchObservations
// (the domain class that owns the SQL and a private handle). The pin is the assignments below: a plain object holding only the port's
// two members is accepted as each service's launchObservations. Were a service to name the store class again, this file would stop
// type-checking (TS2741: the class's private db is missing) and scripts/check-daemon-test-types.mjs would fail on it.
import { describe, expect, it } from "vitest";
import type { AppliedLaunchObservationReads } from "../src/domain/applied-launch-observation-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import type { SeatStatusService } from "../src/domain/seat-status-service.js";
import type { SeatHandoverPlanner } from "../src/domain/seat-handover-planner.js";
import type { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import type { SeatSwitchClientService } from "../src/domain/seat-switch-client-service.js";
import { createFullTestDb } from "./helpers/test-app.js";

const reads: AppliedLaunchObservationReads = { readCurrent: () => null };

describe("the seat services take launch observations through the AppliedLaunchObservationReads port (workspaces-yn3o.1 N1)", () => {
  it("a structural fake of the port is each service's launchObservations", () => {
    const status: ConstructorParameters<typeof SeatStatusService>[0]["launchObservations"] = reads;
    const planner: ConstructorParameters<typeof SeatHandoverPlanner>[0]["launchObservations"] = reads;
    const handover: ConstructorParameters<typeof SeatHandoverService>[0]["launchObservations"] = reads;
    const switchClient: ConstructorParameters<typeof SeatSwitchClientService>[0]["launchObservations"] = reads;
    expect([status, planner, handover, switchClient]).toEqual([reads, reads, reads, reads]);
  });

  it("the store implements the port: it answers the same-connection question for its own handle", () => {
    const db = createFullTestDb();
    try {
      const port: AppliedLaunchObservationReads = new SqliteAppliedLaunchObservations(db);
      expect(sqliteConnectionOf(port).sharesConnectionWith(db)).toBe(true);
      expect(sqliteConnectionOf(port).sharesConnectionWith({})).toBe(false);
    } finally {
      db.close();
    }
  });
});
