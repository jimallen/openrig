import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperatorDeliveryEngine } from "../src/domain/gateway/operator-delivery-engine.js";
import { must } from "./helpers/must.js";

const seen = vi.hoisted(() => ({ engine: undefined as OperatorDeliveryEngine | undefined }));
vi.mock("../src/domain/gateway/operator-delivery-engine.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/domain/gateway/operator-delivery-engine.js")>();
  return {
    ...original,
    makeOperatorDeliveryEngine: (deps: Parameters<typeof original.makeOperatorDeliveryEngine>[0]) => {
      seen.engine = original.makeOperatorDeliveryEngine({ ...deps, registry: { loadHumanRegistry: () => ({
        ok: true, entities: [{ entityId: "operator", class: "human", displayName: "Operator", address: "operator@external",
          connectorBindings: [], prefs: { deliveryClass: "A", availability: "available" } }],
      }) } });
      return seen.engine;
    },
  };
});

describe("index wake ladder delivery config", () => {
  let home: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
    seen.engine = undefined;
  });

  it("the index-constructed delivery engine reads the configured Slack connector through its injected port", async () => {
    home = mkdtempSync(join(tmpdir(), "wake-config-seam-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.resetModules();
    const config = await import("../src/adapters/node-slack-config-files.js");
    config.saveConfig({ ...config.DEFAULT_CONFIG, enabled: true, channel: "C-CONFIGURED" }, home);
    const read = vi.spyOn(config.nodeSlackConfigFiles, "readOwnConfig");
    const { startWakeLadderScheduler } = await import("../src/index.js");
    const { createDb } = await import("../src/db/connection.js");
    const { migrate } = await import("../src/db/migrate.js");
    const { ALL_MIGRATIONS } = await import("../src/db/all-migrations.js");
    const { EventBus } = await import("../src/domain/event-bus.js");
    const { composeQueueRepository } = await import("../src/adapters/sqlite-queue-ports.js");
    const { SqliteRigEventLog } = await import("../src/adapters/sqlite-rig-event-log.js");
    const { sqliteConnectionOf } = await import("../src/adapters/sqlite-connection-identity.js");
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const queueRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const dispatch = vi.fn(() => ({ ok: true as const, decisionId: "decision" }));
    const scheduler = startWakeLadderScheduler(db, { queueRepo, gatewaySubsystem: { dispatch } });
    try {
      expect(seen.engine).toBeDefined();
      expect(sqliteConnectionOf(queueRepo.sessionNames).sharesConnectionWith(db)).toBe(true);
      await must(scheduler).runTickNow();
      const row = await queueRepo.create({ sourceSession: "seat@rig", destinationSession: "receiver@rig", summary: "seam", body: "test", nudge: false });
      expect(await must(seen.engine).dispatchEscalation(row, "fixture")).toMatchObject({ dispatched: true });
      expect(read).toHaveBeenCalledWith(join(home, "slack-connector.json"));
      expect(config.loadConfig(home).channel).toBe("C-CONFIGURED");
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      await scheduler?.stop();
      db.close();
    }
  });
});
