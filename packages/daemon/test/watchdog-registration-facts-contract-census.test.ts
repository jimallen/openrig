import { systemClock } from "../src/adapters/system-clock.js";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { sessionName, type SessionName } from "../src/domain/session-name.js";
import type { WatchdogCoverageCandidate, WatchdogRegistrationFacts } from "../src/domain/watchdog-registration-facts.js";
import { composeWatchdogAutoRegistration, SqliteWatchdogRegistrationFacts } from "../src/adapters/sqlite-watchdog-registration-facts.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { WatchdogAutoRegistration } from "../src/domain/watchdog-auto-registration.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const SRC_ROOT = resolve(import.meta.dirname, "../src");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function inspectSource(filePath: string): { imports: string[]; identifiers: Set<string>; newCount: number } {
  const sf = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports: string[] = [];
  const identifiers: Set<string> = new Set();
  let newCount = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "WatchdogAutoRegistration") newCount += 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, identifiers, newCount };
}

interface Seed { id: string; created: string; candidate: WatchdogCoverageCandidate }
class FakeFacts implements WatchdogRegistrationFacts {
  rigs: Map<NodeId, string | null> = new Map();
  rows: Seed[] = [];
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
    expect(facts.coverageCandidates()).toEqual([must(seeds[3]).candidate, must(seeds[2]).candidate, must(seeds[1]).candidate, must(seeds[0]).candidate]);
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
      const service = kind === "sqlite"
        ? composeWatchdogAutoRegistration(db, { jobsRepo: new SqliteWatchdogJobs(db, systemClock), settingsStore: openSettingsStore() })
        : new WatchdogAutoRegistration({ facts: fake, jobsRepo: new SqliteWatchdogJobs(db, systemClock), settingsStore: openSettingsStore() });
      const audit = vi.spyOn(service, "assertCoverage").mockReturnValue(null);
      service.assertLiveSeatCoverage();
      expect(audit).toHaveBeenCalledExactlyOnceWith(second, sessionName("qa-live@rig"));
    } finally { db.close(); }
  });
  it("composeWatchdogAutoRegistration refuses facts and jobs backed by different real database connections and accepts shared connections", () => {
    const db = createFullTestDb(); const other = createFullTestDb();
    const settingsStore = openSettingsStore();
    try {
      expect(() => composeWatchdogAutoRegistration(db, { jobsRepo: new SqliteWatchdogJobs(db, systemClock), settingsStore })).not.toThrow();
      expect(() => composeWatchdogAutoRegistration(db, { jobsRepo: new SqliteWatchdogJobs(other, systemClock), settingsStore }))
        .toThrow("WatchdogAutoRegistration: watchdog jobs must use the same database connection as db");
    } finally { other.close(); db.close(); }
  });
  it("uses fake aliases and coverage candidates to maintain an existing job without sharesConnectionWith", () => {
    const db = createFullTestDb();
    const facts = new FakeFacts(); facts.rigs.set(first, "rig"); facts.rows.push(must(seeds[0]), must(seeds[1]));
    const aliases = vi.spyOn(facts, "aliasCandidates");
    const candidates = vi.spyOn(facts, "coverageCandidates");
    const warn = vi.fn();
    vi.stubEnv("OPENRIG_POLICIES_IDLE_GATE_QITEM_AUTO_REGISTER", "all");
    try {
      const jobs = new SqliteWatchdogJobs(db, systemClock);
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
  it("checks injected topology and keeps domain WatchdogAutoRegistration free of connection-sharing checks", () => {
    const db = createFullTestDb();
    const facts = new FakeFacts(); facts.rigs.set(first, "other-rig");
    const lookup = vi.spyOn(facts, "rigNameOfSeat");
    const jobs = new SqliteWatchdogJobs(db, systemClock);
    const settings = openSettingsStore();
    try {
      const service = new WatchdogAutoRegistration({ facts, jobsRepo: jobs, settingsStore: settings });
      expect(() => service.ensure(first, sessionName("dev-seat@rig"))).toThrow(/target_mismatch/);
      expect(lookup).toHaveBeenCalledWith(first);
    } finally { db.close(); }
  });
  it("S16 AST census: watchdog domain files carry zero connection-sharing checks and src/ constructs WatchdogAutoRegistration only in adapters/sqlite-watchdog-registration-facts.ts", () => {
    const factsSrc = inspectSource(join(SRC_ROOT, "domain/watchdog-registration-facts.ts"));
    expect(factsSrc.identifiers.has("sharesConnectionWith")).toBe(false);
    expect(factsSrc.imports).not.toContain("./watchdog-jobs-repository.js");

    const domainSrc = inspectSource(join(SRC_ROOT, "domain/watchdog-auto-registration.ts"));
    expect(domainSrc.identifiers.has("sharesConnectionWith")).toBe(false);
    expect(domainSrc.identifiers.has("isConnectionSharedBy")).toBe(false);

    const callers = walkTsFiles(SRC_ROOT)
      .filter((file) => inspectSource(file).newCount > 0)
      .map((file) => relative(SRC_ROOT, file).split("\\").join("/"));
    expect(callers).toEqual(["adapters/sqlite-watchdog-registration-facts.ts"]);
  });
});
