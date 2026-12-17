// workspaces-43k2.43 (F303, F304): the bootstrap run lifecycle. Domain rules over an in-memory ledger; the SQLite adapter's one-commit
// guarantee over a real database.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { appendEventInTransaction } from "../src/adapters/sqlite-rig-event-log.js";
import {
  BootstrapRepository,
  type BootstrapActionRecord,
  type BootstrapRecords,
  type BootstrapRunRecord,
  type BootstrapRunSettlement,
} from "../src/domain/bootstrap-repository.js";
import { BootstrapRuns, settlementOf, type BootstrapOutcome } from "../src/domain/bootstrap-runs.js";
import type { BootstrapStatus } from "../src/domain/bootstrap-types.js";
import type { PersistedEvent, RigEvent } from "../src/domain/rig-event-types.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { BootstrapOrchestrator, type BootstrapSpecFile } from "../src/domain/bootstrap-orchestrator.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { bootstrapOrchestratorDeps, refusingBundleInstallFacts } from "./helpers/bootstrap-orchestrator-deps.js";
import { must } from "./helpers/must.js";

/** An in-memory ledger: runs, their settled event, and the events in commit order. */
class InMemoryBootstrapRecords implements BootstrapRecords {
  readonly runs: Map<string, BootstrapRunRecord & { settledEventSeq: number | null }> = new Map();
  readonly events: PersistedEvent[] = [];

  private append(event: RigEvent): PersistedEvent {
    const persisted: PersistedEvent = { ...event, seq: this.events.length + 1, createdAt: "2030-01-02T03:04:05.000Z" };
    this.events.push(persisted);
    return persisted;
  }

  insertRun(id: string, sourceKind: string, sourceRef: string): void {
    this.runs.set(id, { id, sourceKind, sourceRef, status: "planned", rigId: null, createdAt: timeTextOf("2030-01-02 03:04:05"), appliedAt: null, settledEventSeq: null });
  }

  startRun(id: string, sourceKind: string, sourceRef: string, started: RigEvent): PersistedEvent {
    this.insertRun(id, sourceKind, sourceRef);
    must(this.runs.get(id)).status = "running";
    return this.append(started);
  }

  settleRun(id: string, settlement: BootstrapRunSettlement): PersistedEvent | null {
    const run = this.runs.get(id);
    if (!run) throw new Error(`bootstrap run ${id} does not exist`);
    if (run.settledEventSeq !== null) return null;
    const event = this.append(settlement.event);
    run.status = settlement.status;
    run.rigId = settlement.rigId ?? run.rigId;
    run.settledEventSeq = event.seq;
    return event;
  }

  findRun(id: string): BootstrapRunRecord | undefined {
    return this.runs.get(id);
  }

  listRuns(): BootstrapRunRecord[] {
    return [...this.runs.values()];
  }

  insertAction(): void {
    throw new Error("not used by the run lifecycle");
  }

  listRunActions(): BootstrapActionRecord[] {
    return [];
  }

  findAction(): BootstrapActionRecord | undefined {
    return undefined;
  }
}

const RIG = mintRigId("rig-43k2-43");

function outcome(status: BootstrapStatus, extra: Partial<BootstrapOutcome> = {}): BootstrapOutcome {
  return { status, stages: [], errors: [], ...extra };
}

describe("BootstrapRuns: a run settles once, with its event (workspaces-43k2.43)", () => {
  let records: InMemoryBootstrapRecords;
  let notified: PersistedEvent[];
  let runs: BootstrapRuns;

  beforeEach(() => {
    records = new InMemoryBootstrapRecords();
    notified = [];
    runs = new BootstrapRuns(new BootstrapRepository(records), { notifySubscribers: (event) => notified.push(event) });
  });

  it("start records the run as running with bootstrap.started, and tells subscribers that event", () => {
    const run = runs.start("rig_spec", "/specs/a.yaml");
    expect(run.status).toBe("running");
    expect(records.events.map((e) => e.type)).toEqual(["bootstrap.started"]);
    expect(records.events[0]).toMatchObject({ runId: run.id, sourceRef: "/specs/a.yaml" });
    expect(notified).toEqual(records.events);
  });

  it("open records a plan run as planned and publishes nothing until it settles", () => {
    const run = runs.open("rig_spec", "/specs/a.yaml");
    expect(run.status).toBe("planned");
    expect(records.events).toEqual([]);
    expect(notified).toEqual([]);
  });

  it("a failure after a completed settlement writes nothing and tells no one (F304)", () => {
    const run = runs.start("rig_spec", "/specs/a.yaml");
    expect(runs.settle(run, outcome("completed", { rigId: RIG }), "apply")).toBe(true);
    expect(runs.fail(run, "the route threw afterwards")).toBe(false);
    expect(runs.settle(run, outcome("failed", { errors: ["again"] }), "apply")).toBe(false);
    expect(records.runs.get(run.id)?.status).toBe("completed");
    expect(records.events.map((e) => e.type)).toEqual(["bootstrap.started", "bootstrap.completed"]);
    expect(notified.map((e) => e.type)).toEqual(["bootstrap.started", "bootstrap.completed"]);
  });

  it("fail settles an open run as failed with the error", () => {
    const run = runs.start("rig_spec", "/specs/a.yaml");
    expect(runs.fail(run, "boom")).toBe(true);
    expect(records.runs.get(run.id)?.status).toBe("failed");
    expect(notified.at(-1)).toMatchObject({ type: "bootstrap.failed", runId: run.id, sourceRef: "/specs/a.yaml", error: "boom" });
  });
});

describe("BootstrapOrchestrator.bootstrap: a run with no caller starts and settles through the lifecycle (kernel-boot, topology leaf)", () => {
  type Deps = ConstructorParameters<typeof BootstrapOrchestrator>[0];
  const orchestratorOver = (runs: BootstrapRuns, repo: BootstrapRepository, specFile: BootstrapSpecFile) =>
    new BootstrapOrchestrator(bootstrapOrchestratorDeps(
      { bundleInstallFacts: refusingBundleInstallFacts() },
      { specFile, fsOps: { readFile: () => "", exists: () => false }, bootstrapRepo: repo, bootstrapRuns: runs },
    ));

  let records: InMemoryBootstrapRecords;
  let repo: BootstrapRepository;
  let runs: BootstrapRuns;
  beforeEach(() => {
    records = new InMemoryBootstrapRecords();
    repo = new BootstrapRepository(records);
    runs = new BootstrapRuns(repo, { notifySubscribers: () => undefined });
  });

  it("an apply with no run publishes bootstrap.started, then its outcome, once", async () => {
    const result = await orchestratorOver(runs, repo, { read: () => ({ kind: "unreadable", absent: true, message: "nothing there" }) })
      .bootstrap({ mode: "apply", sourceRef: "/specs/rig.yaml" });
    expect(result.status).toBe("failed");
    expect(records.events.map((e) => e.type)).toEqual(["bootstrap.started", "bootstrap.failed"]);
    expect(records.runs.get(result.runId)?.status).toBe("failed");
  });

  it("a plan with no run publishes only its outcome", async () => {
    const result = await orchestratorOver(runs, repo, { read: () => ({ kind: "unreadable", absent: true, message: "nothing there" }) })
      .bootstrap({ mode: "plan", sourceRef: "/specs/rig.yaml" });
    expect(records.events.map((e) => e.type)).toEqual(["bootstrap.failed"]);
    expect(records.events[0]).toMatchObject({ error: result.errors[0] ?? "plan failed" });
  });

  it("a throw settles the run as failed with its message, then rethrows", async () => {
    // The bundle peek makes its directory before any stage guards a failure: the throw escapes the stages.
    const orchestrator = new BootstrapOrchestrator(bootstrapOrchestratorDeps(
      { bundleInstallFacts: refusingBundleInstallFacts() },
      {
        bootstrapRepo: repo, bootstrapRuns: runs, host: stubOf<Deps["host"]>({ tempDir: () => "/tmp" }),
        bundleIo: stubOf<Deps["bundleIo"]>({ writer: stubOf<Deps["bundleIo"]["writer"]>({ makeUniqueDirectory: () => { throw new Error("disk gone"); } }) }),
      },
    ));
    await expect(orchestrator.bootstrap({ mode: "apply", sourceRef: "/bundles/b.rigbundle", sourceKind: "rig_bundle" })).rejects.toThrow("disk gone");
    const [run] = [...records.runs.values()];
    expect(run?.status).toBe("failed");
    expect(records.events.map((e) => e.type)).toEqual(["bootstrap.started", "bootstrap.failed"]);
    expect(records.events[1]).toMatchObject({ runId: run?.id, error: "disk gone" });
  });
});

describe("settlementOf: the outcome a bootstrap reached, as the run's status and its one event", () => {
  const run = { id: "run-1", sourceRef: "/specs/a.yaml" };

  it("planned: status planned, bootstrap.planned with the stage count", () => {
    expect(settlementOf(run, outcome("planned", { stages: [{ status: "ok" }, { status: "ok" }, { status: "failed" }] }), "plan")).toEqual({
      status: "planned", rigId: null, applied: false, event: { type: "bootstrap.planned", runId: "run-1", sourceRef: "/specs/a.yaml", stages: 3 },
    });
  });

  it("completed: status completed with its rig, bootstrap.completed", () => {
    expect(settlementOf(run, outcome("completed", { rigId: RIG }), "apply")).toEqual({
      status: "completed", rigId: RIG, applied: true, event: { type: "bootstrap.completed", runId: "run-1", rigId: RIG, sourceRef: "/specs/a.yaml" },
    });
  });

  it("completed without a rig is not published as completed", () => {
    expect(settlementOf(run, outcome("completed"), "apply")).toEqual({
      status: "failed", rigId: null, applied: true, event: { type: "bootstrap.failed", runId: "run-1", sourceRef: "/specs/a.yaml", error: "bootstrap completed without a rig" },
    });
  });

  it("partial: ok stages count as completed, failed and blocked stages as failed", () => {
    const stages = [{ status: "ok" }, { status: "ok" }, { status: "failed" }, { status: "blocked" }, { status: "skipped" }];
    expect(settlementOf(run, outcome("partial", { rigId: RIG, stages }), "apply")).toEqual({
      status: "partial", rigId: RIG, applied: true, event: { type: "bootstrap.partial", runId: "run-1", sourceRef: "/specs/a.yaml", rigId: RIG, completed: 2, failed: 2 },
    });
  });

  it("failed: a stage's pane tails stay in the response, never the event (workspaces-o9o.3)", () => {
    const tail = "PANE-TAIL-SENTINEL [oh-my-zsh] Would you like to update? [Y/n]";
    const stages = [{ status: "failed", detail: { code: "instantiate_error", paneTails: [{ logicalId: "dev.shell", paneTail: tail }] } }];
    const settlement = settlementOf(run, outcome("failed", {
      errors: ["all node launches/startups failed — dev.shell: Readiness timeout after 30s — pane tail not stored"],
      stages,
    }), "apply");
    expect(settlement.event).toMatchObject({ type: "bootstrap.failed", error: "all node launches/startups failed — dev.shell: Readiness timeout after 30s — pane tail not stored" });
    expect(JSON.stringify(settlement)).not.toContain("PANE-TAIL-SENTINEL");
  });

  it("failed: the first error, else the mode's own words", () => {
    expect(settlementOf(run, outcome("failed", { errors: ["first", "second"] }), "apply").event).toMatchObject({ type: "bootstrap.failed", error: "first" });
    expect(settlementOf(run, outcome("failed"), "apply").event).toMatchObject({ type: "bootstrap.failed", error: "bootstrap failed" });
    expect(settlementOf(run, outcome("failed"), "plan").event).toMatchObject({ type: "bootstrap.failed", error: "plan failed" });
    expect(settlementOf(run, outcome("failed"), "plan").status).toBe("failed");
  });
});

describe("SqliteBootstrapRecords: a run's outcome and its event commit together", () => {
  let db: Database.Database;
  let records: SqliteBootstrapRecords;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    records = new SqliteBootstrapRecords(db);
  });

  afterEach(() => {
    db.close();
  });

  const eventsOf = (runId: string): string[] =>
    (db.prepare("SELECT type, payload FROM events ORDER BY seq").all() as { type: string; payload: string }[])
      .filter((row) => (JSON.parse(row.payload) as { runId?: string }).runId === runId)
      .map((row) => row.type);
  const runRow = (id: string) =>
    db.prepare("SELECT status, rig_id, applied_at, settled_event_seq FROM bootstrap_runs WHERE id = ?").get(id) as
      { status: string; rig_id: string | null; applied_at: string | null; settled_event_seq: number | null } | undefined;

  it("settles once: the second settlement writes neither status nor event", () => {
    records.startRun("r1", "rig_spec", "/a", { type: "bootstrap.started", runId: "r1", sourceRef: "/a" });
    const first = records.settleRun("r1", { status: "completed", rigId: RIG, applied: true, event: { type: "bootstrap.completed", runId: "r1", rigId: RIG, sourceRef: "/a" } });
    expect(first?.type).toBe("bootstrap.completed");
    expect(runRow("r1")).toMatchObject({ status: "completed", rig_id: RIG, settled_event_seq: first?.seq });
    expect(runRow("r1")?.applied_at).not.toBeNull();
    const second = records.settleRun("r1", { status: "failed", rigId: null, applied: true, event: { type: "bootstrap.failed", runId: "r1", sourceRef: "/a", error: "late" } });
    expect(second).toBeNull();
    expect(runRow("r1")).toMatchObject({ status: "completed", rig_id: RIG, settled_event_seq: first?.seq });
    expect(eventsOf("r1")).toEqual(["bootstrap.started", "bootstrap.completed"]);
  });

  it("a settlement that did not apply the run records no applied time", () => {
    records.insertRun("p1", "rig_spec", "/a");
    records.settleRun("p1", { status: "planned", rigId: null, applied: false, event: { type: "bootstrap.planned", runId: "p1", sourceRef: "/a", stages: 1 } });
    expect(runRow("p1")).toMatchObject({ status: "planned", applied_at: null });
  });

  it("an outcome whose write fails leaves no event behind", () => {
    records.startRun("r2", "rig_spec", "/a", { type: "bootstrap.started", runId: "r2", sourceRef: "/a" });
    db.exec("CREATE TRIGGER refuse_settle BEFORE UPDATE ON bootstrap_runs BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    expect(() => records.settleRun("r2", { status: "completed", rigId: RIG, applied: true, event: { type: "bootstrap.completed", runId: "r2", rigId: RIG, sourceRef: "/a" } })).toThrow(/refused/);
    expect(runRow("r2")).toMatchObject({ status: "running", settled_event_seq: null });
    expect(eventsOf("r2")).toEqual(["bootstrap.started"]);
  });

  it("a start whose event fails leaves no run behind", () => {
    db.exec("CREATE TRIGGER refuse_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    expect(() => records.startRun("r3", "rig_spec", "/a", { type: "bootstrap.started", runId: "r3", sourceRef: "/a" })).toThrow(/refused/);
    expect(runRow("r3")).toBeUndefined();
  });

  it("settling a run that was never recorded is an error, not a silent no-op", () => {
    expect(() => records.settleRun("nope", { status: "failed", rigId: null, applied: true, event: { type: "bootstrap.failed", runId: "nope", sourceRef: "/a", error: "x" } })).toThrow(/does not exist/);
  });
});

describe("migration 153: a run recorded before settlement was tracked is already settled (workspaces-43k2.43, verify-sec F1)", () => {
  const BEFORE_153 = ALL_MIGRATIONS.filter((migration) => !migration.name.startsWith("153_"));
  const RIG = mintRigId("rig-old");

  it("an old completed run, migrated, cannot be settled again: no second write, no second event", () => {
    const db = createDb();
    try {
      migrate(db, BEFORE_153);
      db.prepare("INSERT INTO bootstrap_runs (id, source_kind, source_ref, status, rig_id) VALUES ('old', 'rig_spec', '/a', 'completed', ?)").run(RIG);
      appendEventInTransaction(db, { type: "bootstrap.completed", runId: "old", rigId: RIG, sourceRef: "/a" });
      migrate(db, ALL_MIGRATIONS);
      expect(BEFORE_153.length).toBe(ALL_MIGRATIONS.length - 1);
      const records = new SqliteBootstrapRecords(db);
      const late = records.settleRun("old", { status: "failed", rigId: null, applied: true, event: { type: "bootstrap.failed", runId: "old", sourceRef: "/a", error: "late" } });
      expect(late).toBeNull();
      expect(db.prepare("SELECT status, rig_id FROM bootstrap_runs WHERE id = 'old'").get()).toEqual({ status: "completed", rig_id: RIG });
      const types = (db.prepare("SELECT type FROM events ORDER BY seq").all() as { type: string }[]).map((row) => row.type);
      expect(types).toEqual(["bootstrap.completed"]);
    } finally {
      db.close();
    }
  });

  it("a run recorded after the migration still settles, once", () => {
    const db = createDb();
    try {
      migrate(db, BEFORE_153);
      db.prepare("INSERT INTO bootstrap_runs (id, source_kind, source_ref, status) VALUES ('old', 'rig_spec', '/a', 'planned')").run();
      migrate(db, ALL_MIGRATIONS);
      const records = new SqliteBootstrapRecords(db);
      records.insertRun("new", "rig_spec", "/b");
      migrate(db, ALL_MIGRATIONS); // a later start migrates again: 153 has run once, so the new run stays open
      const first = records.settleRun("new", { status: "planned", rigId: null, applied: false, event: { type: "bootstrap.planned", runId: "new", sourceRef: "/b", stages: 1 } });
      expect(first?.type).toBe("bootstrap.planned");
      expect(records.settleRun("old", { status: "planned", rigId: null, applied: false, event: { type: "bootstrap.planned", runId: "old", sourceRef: "/a", stages: 1 } })).toBeNull();
    } finally {
      db.close();
    }
  });
});
