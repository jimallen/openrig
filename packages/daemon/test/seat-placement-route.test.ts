// workspaces-rang: GET /api/seat/placement.
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { logicalId } from "../src/domain/logical-id.js";
import type { SeatPlacementReader } from "../src/domain/seat-placement/seat-placement.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";

describe("GET /api/seat/placement (workspaces-rang)", () => {
  const app = (reader?: SeatPlacementReader) => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    return createApp({ ...createTestApp(db).appDependencies, ...(reader ? { seatPlacement: reader } : {}) });
  };

  it("lists each seat with its state and where, or why unknown, and passes ?rig through", async () => {
    const asked: Array<string | undefined> = [];
    const reader: SeatPlacementReader = {
      read: (rig) => {
        asked.push(rig);
        return Promise.resolve([
          { seat: { rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig" }, placement: { state: "placed", space: "rig:openrig", tab: "build" } },
          { seat: { rigName: "openrig", logicalId: logicalId("build.impl7"), sessionName: "build-impl7@openrig" }, placement: { state: "unplaced", shownIn: null } },
          { seat: { rigName: "openrig", logicalId: logicalId("verify.qa"), sessionName: "verify-qa@openrig" }, placement: { state: "unknown", reason: "the app: no window" } },
        ]);
      },
    };
    const res = await app(reader).request("/api/seat/placement?rig=openrig");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ seats: [
      { rigName: "openrig", logicalId: "build.impl", sessionName: "build-impl@openrig", state: "placed", space: "rig:openrig", tab: "build" },
      { rigName: "openrig", logicalId: "build.impl7", sessionName: "build-impl7@openrig", state: "unplaced", shownIn: null },
      { rigName: "openrig", logicalId: "verify.qa", sessionName: "verify-qa@openrig", state: "unknown", reason: "the app: no window" },
    ] });
    await app(reader).request("/api/seat/placement");
    expect(asked).toEqual(["openrig", undefined]);
  });

  it("answers 503 when the daemon has no reader", async () => {
    const res = await app().request("/api/seat/placement");
    expect(res.status).toBe(503);
  });
});
