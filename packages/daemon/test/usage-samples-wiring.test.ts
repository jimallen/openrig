import { c5WallClock } from "./helpers/c5-real-clocks.js";
import { instantOf } from "../src/domain/time-values.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { composeContextMonitor } from "../src/adapters/sqlite-context-monitor-composition.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
// 51-08 A1 — the WIRING pin: the series accrues from the REAL 30s tick
// (ContextMonitor.pollOnce), not from a store call a test makes directly.
// PM-ruled decision 1: piggyback the existing tick — no parallel sampler.
// RED-first: written before ContextMonitor accepted a SqliteUsageSamples.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { ContextUsageStore } from "../src/domain/context-usage-store.js";
import type { ContextMonitor } from "../src/domain/context-monitor.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import type { ProviderWindowSampleInput } from "../src/domain/usage-samples.js";
import { providerWindowSamplesFromSignals } from "../src/domain/provider/ports.js";
import type { ProviderSignal } from "../src/domain/provider/provider-types.js";
import type { ReadinessResult } from "../src/domain/runtime-adapter.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

describe("51-08 A1 wiring — the series accrues from the real poll tick", () => {
  let db: Database;
  let store: ContextUsageStore;
  let samples: SqliteUsageSamples;
  let monitor: ContextMonitor;
  let tmpDir: string;
  let sessionName: string;
  let providerRows: ProviderWindowSampleInput[];
  let observedAt: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    tmpDir = mkdtempSync(join(tmpdir(), "usage-samples-wiring-"));  // workspaces-42t: mkdtemp, not a guessable name
    mkdirSync(join(tmpDir, "state", "context-usage"), { recursive: true });
    store = testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir: tmpDir, codexHomeDir: tmpDir });
    samples = new SqliteUsageSamples(db);
    providerRows = [];
    observedAt = c5WallClock.now();

    const rig = rigRepo.createRig("t-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "claude-code" });
    sessionName = "dev-qa@t-rig";
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(session.id);

    monitor = composeContextMonitor(
      db,
      store, new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), new SqliteRigEventLog(db), new SqliteSeatStartupFacts(db), { now: () => instantOf(new Date(observedAt)) },
      {
        ensureContextCollector: vi.fn(),
        checkReady: vi.fn((): Promise<ReadinessResult> => Promise.resolve({ ready: true })),
      },
      undefined,
      undefined,
      samples,
      () => providerRows,
    );
  });

  afterEach(() => {
    monitor.stop();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeSidecar(over: Record<string, unknown> = {}) {
    const safe = sessionName.replace(/[^a-zA-Z0-9@._-]/g, "_");
    writeFileSync(
      join(tmpDir, "state", "context-usage", `${safe}.json`),
      JSON.stringify({
        session_name: sessionName,
        sampled_at: "2026-08-07T09:00:00.000Z",
        context_window: {
          context_window_size: 200000,
          used_percentage: 10,
          remaining_percentage: 90,
          total_input_tokens: 1000,
          total_output_tokens: 100,
        },
        ...over,
      }),
    );
  }

  const seriesCount = (lane: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM usage_samples WHERE lane = ?").get(lane) as { n: number }).n;

  it("two polls over an UNCHANGED sidecar append ONE context row; an advanced sidecar appends the second", async () => {
    writeSidecar();
    await monitor.pollOnce();
    await monitor.pollOnce();
    expect(seriesCount("context")).toBe(1); // idle seat: zero growth on the second tick
    writeSidecar({
      sampled_at: "2026-08-07T09:00:30.000Z",
      context_window: {
        context_window_size: 200000,
        used_percentage: 12,
        remaining_percentage: 88,
        total_input_tokens: 4000,
        total_output_tokens: 300,
      },
    });
    await monitor.pollOnce();
    expect(seriesCount("context")).toBe(2);
    // and the point-in-time lane REGRESSION PIN: context_usage stays a single upserted row
    const cu = db.prepare("SELECT COUNT(*) AS n FROM context_usage").get() as { n: number };
    expect(cu.n).toBe(1);
  });

  // workspaces-pocg.15: the sidecar's and the signal's times are written without milliseconds; the series holds them as written.
  it("the series holds the sidecar's sample time and the signal's reset time as the text they carried (workspaces-pocg.15)", async () => {
    writeSidecar({ sampled_at: "2026-08-07T09:00:00Z" });
    const signal: ProviderSignal = { provider: "claude", seatSession: sessionName, sourceClass: "provider_statusline", authority: "device_local",
      window: "five_hour", usedPercent: 41, resetsAt: "2026-08-07T12:00:00Z", asOf: "2026-08-07T09:00:00.000Z", automationUse: "advisory_only" };
    providerRows = providerWindowSamplesFromSignals([signal]);
    await monitor.pollOnce();
    expect(db.prepare("SELECT lane, sampled_at, resets_at FROM usage_samples ORDER BY id").all()).toEqual([
      { lane: "context", sampled_at: "2026-08-07T09:00:00Z", resets_at: null },
      { lane: "provider_window", sampled_at: "2026-08-07T09:00:00.000Z", resets_at: "2026-08-07T12:00:00Z" },
    ]);
  });

  // workspaces-ucdw: a write input's time is the source's text, not a stored reading: the domain hands the port a plain string.
  it("the inputs handed to the port carry the source's time text as a plain string (workspaces-ucdw)", async () => {
    observedAt = "2001-02-03T04:05:06.000Z";
    writeSidecar({ sampled_at: "2026-08-07T09:00:00Z" });
    const append = vi.spyOn(samples, "appendContextSample");
    await monitor.pollOnce();
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0].sampledAt).toBe("2026-08-07T09:00:00Z");
    expect(append.mock.calls[0]?.[1]).toBe(observedAt);
    const signal: ProviderSignal = { provider: "claude", seatSession: sessionName, sourceClass: "provider_statusline", authority: "device_local",
      window: "five_hour", usedPercent: 41, resetsAt: "2026-08-07T12:00:00Z", asOf: "2026-08-07T09:00:00.000Z", automationUse: "advisory_only" };
    expect(providerWindowSamplesFromSignals([signal])[0]?.resetsAt).toBe("2026-08-07T12:00:00Z");
  });

  it("the provider-window supplier is drained on the same tick, advance-only", async () => {
    observedAt = "2001-02-03T04:05:06.000Z";
    const appendProvider = vi.spyOn(samples, "appendProviderWindowSample");
    writeSidecar();
    providerRows = [
      { seatSession: sessionName, window: "five_hour", usedPercent: 41, resetsAt: timeTextOf("2026-08-07T12:00:00.000Z"), asOf: "2026-08-07T09:00:00.000Z" },
      { seatSession: sessionName, window: "weekly", usedPercent: 12, resetsAt: null, asOf: "2026-08-07T09:00:00.000Z" },
    ];
    await monitor.pollOnce();
    expect(appendProvider.mock.calls.map((call) => call[1])).toEqual([observedAt, observedAt]);
    expect(seriesCount("provider_window")).toBe(2);
    await monitor.pollOnce(); // unchanged supplier output → no growth
    expect(seriesCount("provider_window")).toBe(2);
    providerRows = [
      { seatSession: sessionName, window: "five_hour", usedPercent: 44, resetsAt: timeTextOf("2026-08-07T12:00:00.000Z"), asOf: "2026-08-07T09:05:00.000Z" },
    ];
    await monitor.pollOnce();
    expect(seriesCount("provider_window")).toBe(3);
  });

  it("a throwing provider supplier never breaks the poll (defensive parity with the enforcer seam)", async () => {
    writeSidecar();
    const boom = () => {
      throw new Error("supplier down");
    };
    const m2 = composeContextMonitor(
      db,
      store, new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), new SqliteRigEventLog(db), new SqliteSeatStartupFacts(db), c5WallClock,
      { ensureContextCollector: vi.fn(), checkReady: vi.fn((): Promise<ReadinessResult> => Promise.resolve({ ready: true })) },
      undefined,
      undefined,
      samples,
      boom,
    );
    await expect(m2.pollOnce()).resolves.toBeUndefined();
    expect(seriesCount("context")).toBe(1); // context lane still landed
    m2.stop();
  });
});
