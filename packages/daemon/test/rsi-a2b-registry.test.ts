import { SqliteStorageRetentionAdapter } from "../src/adapters/sqlite-storage-retention.js";
import { SqliteRsiEventFacts } from "../src/adapters/sqlite-rsi-event-facts.js";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HealthProjectionService } from "../src/domain/health/health-detectors.js";
import { DEFAULT_HEALTH_POLICY, validateHealthPolicy } from "../src/domain/health/health-policy.js";
import { createA2bSources } from "../src/domain/rsi/a2b-sources.js";
import { RSI_A2B_DETECTORS, RSI_DETECTORS } from "../src/domain/rsi/detector-ids.js";
import { partitionText, sortedParts } from "../src/domain/rsi/finding-builder.js";
import { RETENTION_DEFAULTS, RETENTION_SWEEP_INTERVAL_MS } from "../src/domain/queue-retention.js";
import { createDaemon } from "../src/startup.js";
import { NOW, cleanupFixtures, fixture } from "./rsi-a2b-fixture.js";
import { testOutboxQuestionsOf } from "./helpers/outbox-ports.js";

afterEach(cleanupFixtures);

const EXPECTED = [
  ["rsi-compaction-storm", "rsi.compaction-storm"],
  ["rsi-context-high-water", "rsi.context-high-water"],
  ["rsi-provider-weekly-window", "rsi.provider-weekly-window"],
  ["rsi-outbox-unsettled", "rsi.outbox-unsettled"],
  ["rsi-permission-stall", "rsi.permission-stall"],
  ["rsi-watchdog-delivery-failure", "rsi.watchdog-delivery-failure"],
  ["rsi-project-report", "rsi.project-report"],
  ["rsi-retention-lag", "rsi.retention-lag"],
  ["rsi-retention-disabled-growth", "rsi.retention-disabled-growth"],
] as const;

describe("the A2b registry", () => {
  it("builds one source per detector, D10 included whether or not the retention sweep is armed", () => {
    const f = fixture();
    const armed = createA2bSources({ eventFactsOf: (connection) => new SqliteRsiEventFacts(connection), outboxQuestionsOf: testOutboxQuestionsOf, storageRetentionOf: (db) => new SqliteStorageRetentionAdapter(db), dbPath: f.dbPath, instanceId: "i", retentionEnabled: true });
    const unarmed = createA2bSources({ eventFactsOf: (connection) => new SqliteRsiEventFacts(connection), outboxQuestionsOf: testOutboxQuestionsOf, storageRetentionOf: (db) => new SqliteStorageRetentionAdapter(db), dbPath: f.dbPath, instanceId: "i", retentionEnabled: false });

    expect(armed.map((s) => [s.name, ...(s.detectors ?? [])])).toEqual(EXPECTED.map(([name, id]) => [name, id]));
    // integ21c review N2: D10 always registers, so every RSI id keeps a source (it reads as a complete zero when unarmed).
    expect(unarmed.map((s) => [s.name, ...(s.detectors ?? [])])).toEqual(EXPECTED.map(([name, id]) => [name, id]));
  });

  it("composes the default Pi compaction class", () => {
    const f = fixture();
    for (let i = 0; i < 9; i++) f.activity({ seat: "verify-sec@eztrack", rawEvent: "active", rawSubtype: "compaction", runtime: "pi", hoursAgo: 2 });
    const sources = createA2bSources({ eventFactsOf: (connection) => new SqliteRsiEventFacts(connection), outboxQuestionsOf: testOutboxQuestionsOf, storageRetentionOf: (db) => new SqliteStorageRetentionAdapter(db), dbPath: f.dbPath, instanceId: "i", retentionEnabled: true, now: () => NOW });
    const source = sources.find((s) => s.name === "rsi-compaction-storm");
    expect(source).toBeDefined();
    const records = new HealthProjectionService([source!]).records();
    expect(records).toHaveLength(1);
    expect(records[0]!.explanation).toContain("pi-compaction 9");
  });

  it("rejects facts on another connection before opening the snapshot", () => {
    const f = fixture();
    const other = f.deps().connection;
    expect(() => createA2bSources({ eventFactsOf: () => new SqliteRsiEventFacts(other), outboxQuestionsOf: testOutboxQuestionsOf, storageRetentionOf: (db) => new SqliteStorageRetentionAdapter(db), dbPath: f.dbPath, instanceId: "i", retentionEnabled: true })).toThrow("RSI event facts must share the source snapshot");
  });

  it("registers exactly the ids RSI_A2B_DETECTORS lists, each once", () => {
    const f = fixture();
    const ids = createA2bSources({ eventFactsOf: (connection) => new SqliteRsiEventFacts(connection), outboxQuestionsOf: testOutboxQuestionsOf, storageRetentionOf: (db) => new SqliteStorageRetentionAdapter(db), dbPath: f.dbPath, instanceId: "i", retentionEnabled: true }).flatMap((s) => [...(s.detectors ?? [])]);

    expect([...ids].sort()).toEqual([...RSI_A2B_DETECTORS].sort());
    expect(new Set(ids).size).toBe(ids.length);
    expect(RSI_A2B_DETECTORS).toHaveLength(9);
    for (const id of RSI_A2B_DETECTORS) expect(RSI_DETECTORS as readonly string[]).toContain(id);
  });

  it("lets a policy disable each id, and disabling one detector skips only its own read", () => {
    const f = fixture();
    // The ids are restated here, not read from the list under test: a dropped id must fail.
    for (const [, id] of EXPECTED) {
      expect(validateHealthPolicy({ ...DEFAULT_HEALTH_POLICY, disabledDetectors: [id] }).disabledDetectors).toEqual([id]);
    }
    const sources = createA2bSources({ eventFactsOf: (connection) => new SqliteRsiEventFacts(connection), outboxQuestionsOf: testOutboxQuestionsOf, storageRetentionOf: (db) => new SqliteStorageRetentionAdapter(db), dbPath: f.dbPath, instanceId: "i", retentionEnabled: true, now: () => NOW });
    const policy = (disabled: string[]) => () => ({ version: "t", policy: { ...DEFAULT_HEALTH_POLICY, disabledDetectors: disabled }, contextPressure: { warningPercent: 95, criticalPercent: 99 } });

    const all = new HealthProjectionService(sources, policy([]));
    all.records();
    expect(all.coverage().map((c) => c.source).sort()).toEqual(EXPECTED.map(([name]) => name).sort());

    const some = new HealthProjectionService(sources, policy(["rsi.outbox-unsettled"]));
    some.records();
    expect(some.coverage().map((c) => c.source).sort()).toEqual(EXPECTED.map(([name]) => name).filter((n) => n !== "rsi-outbox-unsettled").sort());
  });

  it("derives D10's sweep interval from the retention scheduler's own constant", () => {
    expect(RETENTION_SWEEP_INTERVAL_MS).toBe(86_400_000);
    expect(RETENTION_DEFAULTS.usageSamplesRetentionDays).toBe(14);
  });
});

describe("class split rendering", () => {
  it("renders the parts and their sum", () => {
    expect(partitionText([["a", 2], ["b", 3]])).toBe("a 2, b 3 = 5");
    expect(sortedParts(new Map([["b", 1], ["a", 2]]))).toEqual([["a", 2], ["b", 1]]);
  });
});

describe("daemon wiring", () => {
  it("registers all A2b sources on a file-backed daemon and none on an in-memory one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rsi-a2b-wiring-"));
    const fileDaemon = await createDaemon({ dbPath: join(dir, "openrig.sqlite") });
    const memoryDaemon = await createDaemon({ dbPath: ":memory:" });
    try {
      const sources = (daemon: typeof fileDaemon) => (daemon.deps.healthProjection!.list().coverage ?? []).map((c) => c.source);
      for (const name of ["rsi-compaction-storm", "rsi-context-high-water", "rsi-provider-weekly-window", "rsi-outbox-unsettled",
        "rsi-permission-stall", "rsi-watchdog-delivery-failure", "rsi-project-report"]) {
        expect(sources(fileDaemon)).toContain(name);
        expect(sources(memoryDaemon)).not.toContain(name);
      }
    } finally {
      fileDaemon.db.close();
      memoryDaemon.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("daemon wiring: the live retention setting moves D10's line", () => {
  it("reads retention.usage_samples_days on every scan, as the sweep does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rsi-a2b-retention-wiring-"));
    const daemon = await createDaemon({ dbPath: join(dir, "openrig.sqlite") });
    const variable = "OPENRIG_RETENTION_USAGE_SAMPLES_DAYS";
    const previous = process.env[variable];
    try {
      // One sample captured 5 days before the wall clock the daemon reads. Default retention (14 d): inside it.
      daemon.db.prepare("INSERT INTO usage_samples (lane, seat_session, captured_at, used_percentage) VALUES ('context', 's@r', ?, 10)")
        .run(new Date(Date.now() - 10 * 86_400_000).toISOString());
      const lag = () => daemon.deps.healthProjection!.list().records.filter((r) => r.detector === "rsi.retention-lag");
      delete process.env[variable];
      expect(lag()).toEqual([]);

      process.env[variable] = "8"; // line = 8 d + 25 h = 9 d 1 h: the 10-day-old sample is past it
      expect(lag()).toHaveLength(1);

      process.env[variable] = "30";
      expect(lag()).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
      daemon.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("daemon wiring: D15 follows retention.enabled (read at boot) and the live watchdog retention settings", () => {
  const variables = ["OPENRIG_RETENTION_ENABLED", "OPENRIG_RETENTION_WATCHDOG_DAYS", "OPENRIG_RETENTION_WATCHDOG_KEEP_PER_JOB"] as const;
  type Daemon = Awaited<ReturnType<typeof createDaemon>>;

  async function withDaemon(enabled: "true" | "false", body: (daemon: Daemon) => void) {
    const dir = mkdtempSync(join(tmpdir(), "rsi-d15-wiring-"));
    const previous = variables.map((name) => process.env[name]);
    process.env.OPENRIG_RETENTION_ENABLED = enabled;
    delete process.env.OPENRIG_RETENTION_WATCHDOG_DAYS;
    delete process.env.OPENRIG_RETENTION_WATCHDOG_KEEP_PER_JOB;
    const daemon = await createDaemon({ dbPath: join(dir, "openrig.sqlite") });
    try {
      daemon.db.pragma("foreign_keys = OFF");
      const insert = daemon.db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome) VALUES (?, 'job-x', ?, 'skipped')");
      const base = Date.now() - 20 * 86_400_000; // 20 days old: past the 14-day default
      daemon.db.transaction(() => { for (let i = 0; i < 10_100; i++) insert.run(`h-${i}`, new Date(base - i * 1000).toISOString()); })();
      body(daemon);
    } finally {
      variables.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
      daemon.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const growth = (daemon: Daemon) => daemon.deps.healthProjection!.list().records.filter((r) => r.detector === "rsi.retention-disabled-growth");

  it("with the sweep off, fires on 10,100 old watchdog rows (10,050 outside the newest 50), and the live window and keep settings move the line", async () => {
    await withDaemon("false", (daemon) => {
      expect(growth(daemon)).toHaveLength(1);
      process.env.OPENRIG_RETENTION_WATCHDOG_DAYS = "30"; // the 20-day-old rows are now inside retention
      expect(growth(daemon)).toEqual([]);
      delete process.env.OPENRIG_RETENTION_WATCHDOG_DAYS;
      process.env.OPENRIG_RETENTION_WATCHDOG_KEEP_PER_JOB = "200"; // 9,900 stale: under the 10,000 threshold
      expect(growth(daemon)).toEqual([]);
    });
  });

  it("with the sweep on, the same rows are the sweep's backlog and D15 stays silent", async () => {
    await withDaemon("true", (daemon) => {
      expect(growth(daemon)).toEqual([]);
    });
  });
});
