// workspaces-pocg.10.8 (Unit 2, F019-C1): pins that SessionReconciler, SeatLifecycleService.launchFresh,
// and SqliteSeatHandoverTransitions all route superseding through planFreshLaunch (SEAT-INV-3) and
// binding/startup writes through SeatWriter (SEAT-INV-2, SEAT-INV-5), with zero direct bypasses.
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatHandoverFacts } from "../src/adapters/sqlite-seat-handover-facts.js";
import { SqliteSeatHandoverTransitions } from "../src/adapters/sqlite-seat-handover-transitions.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSessionReconcilerStorage } from "../src/adapters/sqlite-session-reconciler-storage.js";
import { composeSessionReconciler } from "../src/adapters/sqlite-session-reconciler-composition.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TmuxAdapter, type SessionProbe, type TmuxPane } from "../src/adapters/tmux.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { planFreshLaunch, seatId, seatViolations, type SeatId } from "../src/domain/seat/seat.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { parseInstant } from "../src/domain/time-values.js";
import { hostOfAdapter } from "./helpers/host-environment.js";
import { InMemorySeats } from "./helpers/in-memory-seats.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { must } from "./helpers/must.js";

class StandInHost extends TmuxAdapter {
  private readonly panes: () => string[];
  override readonly hostKind = "hc" as const;
  constructor(panes: () => string[]) {
    super(
      () => Promise.reject(new Error("stand-in: no exec")),
      undefined,
      () => Promise.reject(new Error("stand-in: no exec")),
    );
    this.panes = panes;
  }
  override hasSession(): Promise<boolean> { return Promise.resolve(true); }
  override probeSession(): Promise<SessionProbe> { return Promise.resolve({ state: "present" }); }
  override listPanes(): Promise<TmuxPane[]> {
    return Promise.resolve(this.panes().map((id, index) => ({ id, index, cwd: "/tmp", width: 80, height: 24, active: index === 0 })));
  }
  override getPaneCommand(): Promise<string | null> { return Promise.resolve("zsh"); }
}

class RecordingSeatWriter extends SqliteSeatWriter {
  readonly reconciledSeats: SeatId[] = [];
  readonly supersededSeats: SeatId[] = [];
  override reconcileClaimedSeat(
    id: SeatId,
    input: Parameters<SqliteSeatWriter["reconcileClaimedSeat"]>[1],
  ): ReturnType<SqliteSeatWriter["reconcileClaimedSeat"]> {
    this.reconciledSeats.push(id);
    return super.reconcileClaimedSeat(id, input);
  }
  override supersedeForFreshLaunch(
    id: SeatId,
    opts?: Parameters<SqliteSeatWriter["supersedeForFreshLaunch"]>[1],
  ): ReturnType<SqliteSeatWriter["supersedeForFreshLaunch"]> {
    this.supersededSeats.push(id);
    return super.supersedeForFreshLaunch(id, opts);
  }
}

describe("workspaces-pocg.10.8 (F019-C1): behavioral SEAT-INV-3 & SEAT-INV-2 pins", () => {
  let db: Database.Database;
  let composedRigRepo: ComposedRigRepository;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let reader: SqliteSeatReader;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    reader = new SqliteSeatReader(db);
  });

  afterEach(() => {
    db.close();
  });

  it("SessionReconciler supersedes BOTH detached and running rows via SeatWriter.reconcileClaimedSeat (planFreshLaunch)", async () => {
    const rig = rigRepo.createRig("f019-rec");
    const logical = mintLogicalId("dev.impl");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "terminal", cwd: "/tmp" });
    const name = mintSessionName("dev-impl@f019-rec");
    const sExited = registry.registerSession(node.id, name);
    registry.transition(sExited.id, "exited", { stopIntent: true });
    const sDetached = registry.registerSession(node.id, name);
    registry.transition(sDetached.id, "detached");
    const sRunning = registry.registerSession(node.id, name);
    registry.transition(sRunning.id, "running");

    const writer = new RecordingSeatWriter(db, registry);
    const host = new StandInHost(() => ["t9"]);
    const reconciler = composeSessionReconciler(composedRigRepo, {
      sessionNames: new SqliteSessionNameLookup(db),
      seatWriter: writer,
      storage: new SqliteSessionReconcilerStorage(db),
      sessionRecords: registry.sessionRecords,
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      tmuxAdapter: host,
      host: hostOfAdapter(host),
    });

    const out = await reconciler.reconcileSession({ sessionName: name, rigId: rig.id, logicalId: logical });
    expect(out.ok).toBe(true);
    expect(writer.reconciledSeats).toEqual([seatId(rig.id, logical)]);

    const seat = must(reader.seat(seatId(rig.id, logical)));
    expect(seat.sessions.map((s) => [s.sessionId, s.status])).toEqual([
      [sExited.id, "exited"],
      [sDetached.id, "superseded"],
      [sRunning.id, "superseded"],
      [must(seat.sessions.at(-1)).sessionId, "running"],
    ]);
    expect(seat.binding).toEqual({
      attachmentKind: "hc",
      tmuxSession: name,
      tmuxWindow: null,
      tmuxPane: null,
      terminalAddress: "t9",
      externalSessionName: null,
    });
    expect(seatViolations(seat)).toEqual([]);
  });

  it("SqliteSeatHandoverTransitions.commitHandover supersedes BOTH detached and running rows via planFreshLaunch and writes hc/tmux bindings through SeatWriter", () => {
    const rig = rigRepo.createRig("f019-ho");
    const logical = mintLogicalId("dev.impl");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
    const name = mintSessionName("dev-impl@f019-ho");
    const sExited = registry.registerSession(node.id, name);
    registry.transition(sExited.id, "exited", { stopIntent: true });
    const sDetached = registry.registerSession(node.id, name);
    registry.transition(sDetached.id, "detached");
    const sRunning = registry.registerSession(node.id, name);
    registry.transition(sRunning.id, "running");

    const discoveryRepo = new SqliteDiscoveryRepository(db);
    const discovered = discoveryRepo.upsertDiscoveredSession({
      tmuxSession: name,
      tmuxWindow: "0",
      tmuxPane: "%3",
      runtimeHint: "claude-code",
      confidence: "high",
      cwd: "/tmp",
    });

    const transitions = new SqliteSeatHandoverTransitions(db, {
      rigRepo,
      sessionRegistry: registry,
      sessionRecords: registry.sessionRecords,
      discoveryRepo,
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      launchGenerations: testLaunchGenerations(db),
    });
    const handoverSeat = must(new SqliteSeatHandoverFacts(db).seat(rig.id, logical));

    const committed = transitions.commitHandover({
      rigId: rig.id,
      logicalId: logical,
      node: handoverSeat,
      previousSessionName: name,
      discovered,
      occupantGeneration: "gen-handover-1",
      appliedLaunch: null,
      reportedSource: { raw: "fresh", mode: "fresh", ref: null, defaulted: false },
      reason: "f019-test",
      operator: "build-arch",
      handoverAt: parseInstant("2026-12-07T06:35:00.000Z"),
      decision: {
        origin: "launched",
        continuityOutcome: "fresh",
        binding: { attachmentType: "hc", tmuxSession: name, terminalAddress: "t14" },
        successorToken: null,
      },
    });

    expect(committed.previousSessionIdsSuperseded).toEqual([sDetached.id, sRunning.id]);
    const seat = must(reader.seat(seatId(rig.id, logical)));
    expect(seat.sessions.map((s) => [s.sessionId, s.status])).toEqual([
      [sExited.id, "exited"],
      [sDetached.id, "superseded"],
      [sRunning.id, "superseded"],
      [committed.newSessionId, "running"],
    ]);
    expect(seat.binding).toEqual({
      attachmentKind: "hc",
      tmuxSession: name,
      tmuxWindow: null,
      tmuxPane: null,
      terminalAddress: "t14",
      externalSessionName: null,
    });
    expect(seatViolations(seat)).toEqual([]);
  });

  it("SqliteSeatHandoverTransitions.commitHandover writes a tmux binding via SeatWriter.replaceBinding and clears any prior hc terminalAddress", () => {
    const rig = rigRepo.createRig("f019-ho-tmux");
    const logical = mintLogicalId("dev.impl");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
    const name = mintSessionName("dev-impl@f019-ho-tmux");
    const sRunning = registry.registerSession(node.id, name);
    registry.transition(sRunning.id, "running");
    const writer = new SqliteSeatWriter(db, registry);
    writer.replaceBinding(seatId(rig.id, logical), {
      attachmentKind: "hc",
      tmuxSession: name,
      tmuxWindow: null,
      tmuxPane: null,
      terminalAddress: "t99",
      externalSessionName: null,
    });

    const discoveryRepo = new SqliteDiscoveryRepository(db);
    const discovered = discoveryRepo.upsertDiscoveredSession({
      tmuxSession: name,
      tmuxWindow: "1",
      tmuxPane: "%8",
      runtimeHint: "claude-code",
      confidence: "high",
      cwd: "/tmp",
    });

    const transitions = new SqliteSeatHandoverTransitions(db, {
      rigRepo,
      sessionRegistry: registry,
      sessionRecords: registry.sessionRecords,
      discoveryRepo,
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      launchGenerations: testLaunchGenerations(db),
    });
    const handoverSeat = must(new SqliteSeatHandoverFacts(db).seat(rig.id, logical));

    transitions.commitHandover({
      rigId: rig.id,
      logicalId: logical,
      node: handoverSeat,
      previousSessionName: name,
      discovered,
      occupantGeneration: "gen-handover-tmux",
      appliedLaunch: null,
      reportedSource: { raw: "fresh", mode: "fresh", ref: null, defaulted: false },
      reason: "f019-tmux-test",
      operator: "build-arch",
      handoverAt: parseInstant("2026-12-07T06:36:00.000Z"),
      decision: {
        origin: "launched",
        continuityOutcome: "fresh",
        binding: { attachmentType: "tmux", tmuxSession: name, tmuxWindow: "1", tmuxPane: "%8" },
        successorToken: null,
      },
    });

    const seat = must(reader.seat(seatId(rig.id, logical)));
    expect(seat.binding).toEqual({
      attachmentKind: "tmux",
      tmuxSession: name,
      tmuxWindow: "1",
      tmuxPane: "%8",
      terminalAddress: null,
      externalSessionName: null,
    });
    expect(seatViolations(seat)).toEqual([]);
  });

  it("planFreshLaunch and supersedeForFreshLaunch(alsoSupersede) agree across SqliteSeatWriter and InMemorySeats: supersedes named exited + live/detached, preserves unnamed exited, ignores foreign ids", () => {
    const rig = rigRepo.createRig("f019-also");
    const logical = mintLogicalId("dev.impl");
    const id = seatId(rig.id, logical);
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
    const name = mintSessionName("dev-impl@f019-also");
    const sHistoricalExited = registry.registerSession(node.id, name);
    registry.transition(sHistoricalExited.id, "exited", { stopIntent: true });
    const sJustStopped = registry.registerSession(node.id, name);
    registry.transition(sJustStopped.id, "exited", { stopIntent: true });
    const sDetached = registry.registerSession(node.id, name);
    registry.transition(sDetached.id, "detached");

    const beforeSqlite = must(reader.seat(id));
    expect(planFreshLaunch(beforeSqlite).supersede).toEqual([sDetached.id]);
    expect(planFreshLaunch(beforeSqlite, { alsoSupersede: [sJustStopped.id, "foreign-id"] }).supersede).toEqual([
      sJustStopped.id,
      sDetached.id,
    ]);

    const fake = new InMemorySeats();
    fake.add(beforeSqlite);

    const sqliteWriter = new SqliteSeatWriter(db, registry);
    const sqliteOut = sqliteWriter.supersedeForFreshLaunch(id, { alsoSupersede: [sJustStopped.id, "foreign-id"] });
    const fakeOut = fake.supersedeForFreshLaunch(id, { alsoSupersede: [sJustStopped.id, "foreign-id"] });

    expect(sqliteOut).toEqual({ kind: "done", superseded: [sJustStopped.id, sDetached.id] });
    expect(fakeOut).toEqual(sqliteOut);
    expect(must(reader.seat(id)).sessions.map((s) => [s.sessionId, s.status])).toEqual([
      [sHistoricalExited.id, "exited"],
      [sJustStopped.id, "superseded"],
      [sDetached.id, "superseded"],
    ]);
    expect(must(fake.seat(id)).sessions.map((s) => [s.sessionId, s.status])).toEqual(
      must(reader.seat(id)).sessions.map((s) => [s.sessionId, s.status]),
    );
  });
});

function collectMemberAndIdReferences(relPath: string): { calls: string[]; identifiers: Set<string>; imports: string[] } {
  const fullPath = new URL(`../src/${relPath}`, import.meta.url).pathname;
  const text = readFileSync(fullPath, "utf8");
  const sf = ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true);
  const calls: string[] = [];
  const identifiers: Set<string> = new Set();
  const imports: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    }
    if (ts.isIdentifier(node)) {
      identifiers.add(node.text);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      calls.push(node.expression.getText(sf));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { calls, identifiers, imports };
}

describe("workspaces-pocg.10.8 (F019-C1): structural census across variants 1-3", () => {
  it("SessionReconciler and SqliteSessionReconcilerStorage have zero listRunningSessionIds, sessionRecords.markSuperseded, sessionRecords.bind, or registerClaimedSession bypasses", () => {
    const rec = collectMemberAndIdReferences("domain/session-reconciler.ts");
    const store = collectMemberAndIdReferences("adapters/sqlite-session-reconciler-storage.ts");
    expect(rec.identifiers.has("listRunningSessionIds")).toBe(false);
    expect(store.identifiers.has("listRunningSessionIds")).toBe(false);
    expect(rec.calls.filter((c) => /sessionRecords\.(markSuperseded|bind|registerClaimedSession)$/.test(c))).toEqual([]);
    expect(store.calls.filter((c) => /sessionRecords\.(markSuperseded|bind|registerClaimedSession)$/.test(c))).toEqual([]);
    expect(store.calls.some((c) => c.endsWith("seatWriter.reconcileClaimedSeat"))).toBe(true);
  });

  it("SeatLifecycleService snapshots through SeatReader and supersedes through SeatWriter (zero direct session write bypasses)", () => {
    const sls = collectMemberAndIdReferences("domain/seat-lifecycle-service.ts");
    expect(sls.identifiers.has("unretiredSessionIdsOf")).toBe(false);
    expect(sls.calls.filter((c) => /sessionRecords\.(markSuperseded|transitionStartup)$/.test(c))).toEqual([]);
    expect(sls.identifiers.has("planFreshLaunch")).toBe(false);
    expect(sls.calls.some((c) => c.endsWith("seats.freshLaunchSupersedable"))).toBe(true);
    const reader = collectMemberAndIdReferences("adapters/sqlite-seat-reader.ts");
    expect(reader.identifiers.has("planFreshLaunch")).toBe(true);
    expect(sls.calls.some((c) => c.endsWith("seatWriter.supersedeForFreshLaunch"))).toBe(true);
    expect(sls.calls.some((c) => c.endsWith("seatWriter.markStartup"))).toBe(true);
  });

  it("SqliteSeatHandoverTransitions uses SqliteSeatWriter.supersedeForFreshLaunch + replaceBinding (zero supersedeLiveSessions or direct writeSeatBinding)", () => {
    const ho = collectMemberAndIdReferences("adapters/sqlite-seat-handover-transitions.ts");
    expect(ho.identifiers.has("supersedeLiveSessions")).toBe(false);
    expect(ho.identifiers.has("writeSeatBinding")).toBe(false);
    expect(ho.imports).not.toContain("./sqlite-seat-binding.js");
    expect(ho.calls.some((c) => c.endsWith("seatWriter.supersedeForFreshLaunch"))).toBe(true);
    expect(ho.calls.some((c) => c.endsWith("seatWriter.replaceBinding"))).toBe(true);
  });
});
