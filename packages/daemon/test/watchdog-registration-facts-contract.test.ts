import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { sessionName, type SessionName } from "../src/domain/session-name.js";
import type { WatchdogCoverageCandidate, WatchdogRegistrationFacts } from "../src/domain/watchdog-registration-facts.js";
import { SqliteWatchdogRegistrationFacts } from "../src/adapters/sqlite-watchdog-registration-facts.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { WatchdogAutoRegistration } from "../src/domain/watchdog-auto-registration.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { createFullTestDb } from "./helpers/test-app.js";

interface Seed { id: string; created: string; candidate: WatchdogCoverageCandidate }
class FakeFacts implements WatchdogRegistrationFacts {
  rigs = new Map<NodeId, string | null>();
  rows: Seed[] = [];
  connectionMatches = true;
  sharesConnectionWith(): boolean { return this.connectionMatches; }
  rigNameOfSeat(node: NodeId): string | null { return this.rigs.get(node) ?? null; }
  coverageCandidates(): WatchdogCoverageCandidate[] {
    return [...this.rows].sort((a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id)).map(row => row.candidate);
  }
  aliasCandidates(node: NodeId): SessionName[] {
    return [...this.rows].filter(row => row.candidate.nodeId === node)
      .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id)).map(row => row.candidate.sessionName);
  }
}
const first = nodeId("node-a"), second = nodeId("node-b"), orphan = nodeId("node-orphan");
const seeds: Seed[] = [
  { id: "s-a", created: "2026-01-01", candidate: { nodeId: first, sessionName: sessionName("dev-old@rig"), status: "stopped" } },
  { id: "s-b", created: "2026-01-02 12:34:56", candidate: { nodeId: first, sessionName: sessionName("dev-new@rig"), status: "running" } },
  { id: "s-c", created: "2026-01-02 12:34:56", candidate: { nodeId: second, sessionName: sessionName("qa-new@rig"), status: "running" } },
  { id: "s-d", created: "2026-01-02 12:34:56", candidate: { nodeId: first, sessionName: sessionName("dev-tied@rig"), status: "running" } },
];

describe.each(["sqlite", "fake"] as const)("watchdog registration facts: %s", kind => {
  const db = createFullTestDb();
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-id', 'rig')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'rig-id', ?)").run(first, "a");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'rig-id', ?)").run(second, "b");
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'missing-rig', 'orphan')").run(orphan);
  db.pragma("foreign_keys = ON");
  const fake = new FakeFacts(); fake.rigs.set(first, "rig"); fake.rigs.set(second, "rig"); fake.rigs.set(orphan, null);
  for (const row of seeds) {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(row.id, row.candidate.nodeId, row.candidate.sessionName, row.candidate.status, row.created);
    fake.rows.push(row);
  }
  const facts: WatchdogRegistrationFacts = kind === "sqlite" ? new SqliteWatchdogRegistrationFacts(db) : fake;
  afterEach(() => db.close());
  it("answers topology, newest coverage and chronological alias facts", () => {
    expect(facts.rigNameOfSeat(first)).toBe("rig");
    expect(facts.rigNameOfSeat(orphan)).toBeNull();
    expect(facts.rigNameOfSeat(nodeId("missing"))).toBeNull();
    expect(facts.coverageCandidates()).toEqual([seeds[3]!.candidate, seeds[2]!.candidate, seeds[1]!.candidate, seeds[0]!.candidate]);
    expect(facts.aliasCandidates(first)).toEqual([sessionName("dev-old@rig"), sessionName("dev-new@rig"), sessionName("dev-tied@rig")]);
    expect(facts.aliasCandidates(nodeId("missing"))).toEqual([]);
  });
});

describe("registration consumes injected facts", () => {
  it.each(["sqlite", "fake"] as const)("audits the live node but not a distinct node whose latest session exited (%s)", kind => {
    const db = createFullTestDb();
    const fake = new FakeFacts();
    const rows: Seed[] = [
      { id: "old", created: "2026-01-01", candidate: { nodeId: first, sessionName: sessionName("dev-old@rig"), status: "running" } },
      { id: "exited", created: "2026-01-02", candidate: { nodeId: first, sessionName: sessionName("dev-exited@rig"), status: "exited" } },
      { id: "live", created: "2026-01-03", candidate: { nodeId: second, sessionName: sessionName("qa-live@rig"), status: "running" } },
    ];
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-id', 'rig')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'rig-id', ?)").run(first, "a");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'rig-id', ?)").run(second, "b");
      for (const row of rows) {
        db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(row.id, row.candidate.nodeId, row.candidate.sessionName, row.candidate.status, row.created);
        fake.rows.push(row);
      }
      const facts = kind === "sqlite" ? new SqliteWatchdogRegistrationFacts(db) : fake;
      const service = new WatchdogAutoRegistration({ facts, jobsRepo: new SqliteWatchdogJobs(db), settingsStore: openSettingsStore() });
      const audit = vi.spyOn(service, "assertCoverage").mockReturnValue(null);
      service.assertLiveSeatCoverage();
      expect(audit).toHaveBeenCalledExactlyOnceWith(second, sessionName("qa-live@rig"));
    } finally { db.close(); }
  });
  it("refuses facts and jobs backed by different real database connections", () => {
    const db = createFullTestDb(); const other = createFullTestDb();
    try {
      const facts = new SqliteWatchdogRegistrationFacts(db);
      expect(facts.sharesConnectionWith(new SqliteWatchdogJobs(db))).toBe(true);
      expect(facts.sharesConnectionWith(new SqliteWatchdogJobs(other))).toBe(false);
    } finally { other.close(); db.close(); }
  });
  it("uses fake aliases and coverage candidates to maintain an existing job", () => {
    const db = createFullTestDb();
    const facts = new FakeFacts(); facts.rigs.set(first, "rig"); facts.rows.push(seeds[0]!, seeds[1]!);
    const aliases = vi.spyOn(facts, "aliasCandidates");
    const candidates = vi.spyOn(facts, "coverageCandidates");
    const warn = vi.fn();
    vi.stubEnv("OPENRIG_POLICIES_IDLE_GATE_QITEM_AUTO_REGISTER", "all");
    try {
      const jobs = new SqliteWatchdogJobs(db);
      jobs.register({ policy: "idle-gate-qitem", specYaml: "policy: idle-gate-qitem", targetSession: "dev-old@rig", intervalSeconds: 60, registeredBySession: "daemon@kernel" });
      const service = new WatchdogAutoRegistration({ facts, jobsRepo: jobs, settingsStore: openSettingsStore(), warn });
      expect(service.ensure(first, sessionName("dev-new@rig"))?.targetSession).toBe("dev-new@rig");
      expect(jobs.listAll()).toHaveLength(1);
      expect(aliases).toHaveBeenCalledWith(first);
      service.assertLiveSeatCoverage();
      expect(candidates).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); db.close(); }
  });
  it("checks injected topology and keeps the mismatched-connection guard", () => {
    const db = createFullTestDb();
    const facts = new FakeFacts(); facts.rigs.set(first, "other-rig");
    const lookup = vi.spyOn(facts, "rigNameOfSeat");
    const jobs = new SqliteWatchdogJobs(db);
    const settings = openSettingsStore();
    try {
      const service = new WatchdogAutoRegistration({ facts, jobsRepo: jobs, settingsStore: settings });
      expect(() => service.ensure(first, sessionName("dev-seat@rig"))).toThrow(/target_mismatch/);
      expect(lookup).toHaveBeenCalledWith(first);
      facts.connectionMatches = false;
      expect(() => new WatchdogAutoRegistration({ facts, jobsRepo: jobs, settingsStore: settings })).toThrow(/same database connection/);
    } finally { db.close(); }
  });
});
