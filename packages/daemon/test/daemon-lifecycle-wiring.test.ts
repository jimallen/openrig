import { describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import { SqliteDaemonLifecycle } from "../src/adapters/sqlite-daemon-lifecycle.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 8.3 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_300) });

// review50-r1 follow-on: the store data-layer is unit-tested, but the boot WIRING
// (startup calls recordBoot) was proven only by the live kill-9 e2e — a future
// wiring drop would pass CI silently. This cheap boot-level pin closes that gap.
describe("P7 wiring pin — startup recordBoot ran at boot", () => {
  it("the lifecycle boot row exists after createDaemon boot (removing the recordBoot call fails HERE)", async () => {
    const { db } = await createDaemon({ dbPath: ":memory:" });
    const rec = new SqliteDaemonLifecycle(db).get();
    expect(rec).not.toBeNull();
    expect(must(rec).bootEpoch).toBeTruthy();
    expect(must(rec).startedAt).toBeTruthy();
    expect(must(rec).stoppedAt).toBeNull(); // a fresh boot has no clean-shutdown mark yet
  });
});
