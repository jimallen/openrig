// workspaces-pocg.9.57 (S14, U12d Slice 3 — final U12d SEAM_CALLER):
// AST/source census pinning ZERO isConnectionSharedBy/runInTransaction/runTransaction/persistWithinTransaction
// or connection guards in domain/node-launcher.ts, ZERO direct `new NodeLauncher` in src/ outside
// adapters/sqlite-lifecycle-a-composition.ts, and ZERO `new SqliteNodeLauncherStorage` in test/ outside this file;
// pure in-memory NodeLauncher.launchNode execution order, pane-unverified verdict callback, and commit-failure
// cleanup; real-SQLite SqliteNodeLauncherStorage.commitNodeLaunch atomicity & rollback; and all 5 composeNodeLauncher
// guard refusal-order pairs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { SqlitePersonaLaunchWriter } from "../src/adapters/sqlite-persona-launch-writer.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigLifecycleStorage } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteReconcilerRecords } from "../src/adapters/sqlite-reconciler-records.js";
import { deriveRehydrateOccupantsByNode } from "../src/domain/active-occupant.js";
import { markDeliberateStops, readFreshOccupantRelations } from "../src/domain/fresh-occupant-relation.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { findSessionOwnerOtherThan } from "../src/domain/session-ownership.js";
import { EventBus } from "../src/domain/event-bus.js";
import { InMemoryLaunchLedger, LaunchGenerations } from "../src/domain/launch-ledger.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import {
  NodeLauncher,
  type NodeLaunchCommit,
  type NodeLaunchCommitResult,
  type NodeLauncherStorage,
} from "../src/domain/node-launcher.js";
import { paneObservationVerdict } from "../src/domain/terminal/pane-binding-observation.js";
import { identityOfVerdict, seatId } from "../src/domain/seat/seat.js";
import type { RigEventLog, StoredEvent } from "../src/domain/rig-event-log.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { Binding, Session } from "../src/domain/types.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "../src");
const TEST_DIR = HERE;
const NODE_LAUNCHER_FILE = path.join(SRC_DIR, "domain/node-launcher.ts");
const SQLITE_NODE_LAUNCHER_STORAGE_FILE = path.join(SRC_DIR, "adapters/sqlite-node-launcher-storage.ts");

const FORBIDDEN_U12D_IDENTIFIERS = new Set([
  "sharesConnectionWith",
  "isConnectionSharedBy",
  "runTransaction",
  "runInTransaction",
  "persistWithinTransaction",
]);

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function scanIdentifiers(rel: string, src: string, forbidden: ReadonlySet<string>): string[] {
  // Lossless AST prefilter (workspaces-9bd48): TS identifiers only escape via \u.
  let mayMatch = src.includes("\\u");
  if (!mayMatch) {
    for (const name of forbidden) {
      if (src.includes(name)) { mayMatch = true; break; }
    }
  }
  if (!mayMatch) return [];
  const hits: string[] = [];
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, false);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && forbidden.has(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${rel}:${String(line)}:${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function scanNewExpression(rel: string, src: string, ctorName: string): string[] {
  if (!src.includes(ctorName) && !src.includes("\\u")) return [];
  const hits: string[] = [];
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, false);
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === ctorName) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${rel}:${String(line)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

const openDbs: Database.Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) {
    if (db.open) db.close();
  }
});

function createLaunchDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);
  return db;
}

function makeInMemoryEventLog(): {
  log: RigEventLog;
  record(ev: PersistedEvent): void;
} {
  const rows: StoredEvent[] = [];
  const unavailable = (): never => {
    throw new Error("In-memory RigEventLog should not be queried in pure launchNode tests");
  };
  const log: RigEventLog = {
    isInTransaction: () => false,
    isOpen: () => true,
    append: unavailable,
    eventsAfter: (seq: number) => rows.filter((r) => r.seq > seq),
    eventsForRigAfter: (rigId, seq) => rows.filter((r) => r.rigId === rigId && r.seq > seq),
    latestSeq: () => rows.reduce((max, r) => Math.max(max, r.seq), 0),
    hasAgentBoundarySince: unavailable,
    hasAgentActivityOfKindsSince: unavailable,
    recentAgentActivityPayloads: unavailable,
    latestSeatSkillsDriftObservation: unavailable,
    freshLaunchEvents: unavailable,
    restoreStartedEvent: unavailable,
    nextRestoreStartedSeq: unavailable,
    firstRestoreCompletedBetween: unavailable,
    restoreReconciliationsOfAttempt: unavailable,
    damagedRestoreReconciliationSeqs: unavailable,
    nodeEventsNewestFirst: unavailable,
    rigEventsNewestFirst: unavailable,
    eventsNewestFirst: unavailable,
    eventsOfTypesByNode: unavailable,
    latestRestoreCompletedAfter: unavailable,
    latestNodeReconciliationOfAttempt: unavailable,
    latestDamagedNodeReconciliationSeqAfter: unavailable,
  };
  return {
    log,
    record(ev: PersistedEvent): void {
      rows.push({
        seq: ev.seq,
        rigId: "rigId" in ev ? (ev.rigId ?? null) : null,
        nodeId: "nodeId" in ev ? ev.nodeId : null,
        type: ev.type,
        payload: JSON.stringify(ev),
        createdAt: storedTimeOf(ev.createdAt),
      });
    },
  };
}

function readRowField(row: unknown, field: string): unknown {
  if (typeof row !== "object" || row === null) {
    throw new Error(`Expected object row when reading ${field}`);
  }
  return Reflect.get(row, field);
}

describe("workspaces-pocg.9.57 (S14, U12d Slice 3): AST/source census", () => {
  it("domain/node-launcher.ts and adapters/sqlite-node-launcher-storage.ts hold ZERO sharesConnectionWith, isConnectionSharedBy, runTransaction, runInTransaction, or persistWithinTransaction identifiers", () => {
    const domainSrc = fs.readFileSync(NODE_LAUNCHER_FILE, "utf8");
    const storageSrc = fs.readFileSync(SQLITE_NODE_LAUNCHER_STORAGE_FILE, "utf8");
    expect(scanIdentifiers("domain/node-launcher.ts", domainSrc, FORBIDDEN_U12D_IDENTIFIERS)).toEqual([]);
    expect(scanIdentifiers("adapters/sqlite-node-launcher-storage.ts", storageSrc, FORBIDDEN_U12D_IDENTIFIERS)).toEqual([]);
  });

  it("no src/ file outside adapters/sqlite-lifecycle-a-composition.ts constructs new NodeLauncher directly", () => {
    const hits: string[] = [];
    for (const file of collectTsFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, file).split(path.sep).join("/");
      if (rel === "adapters/sqlite-lifecycle-a-composition.ts") continue;
      hits.push(...scanNewExpression(rel, fs.readFileSync(file, "utf8"), "NodeLauncher"));
    }
    expect(hits).toEqual([]);
  });

  it("no test/ file outside this contract suite constructs new SqliteNodeLauncherStorage directly", () => {
    const hits: string[] = [];
    for (const file of collectTsFiles(TEST_DIR)) {
      const rel = path.relative(TEST_DIR, file).split(path.sep).join("/");
      if (rel === "node-launcher-u12d-contract-census.test.ts") continue;
      hits.push(...scanNewExpression(rel, fs.readFileSync(file, "utf8"), "SqliteNodeLauncherStorage"));
    }
    expect(hits).toEqual([]);
  });

  it("positive controls: scanners catch synthetic regressions", () => {
    expect(
      scanIdentifiers(
        "domain/node-launcher.ts",
        "this.storage.sharesConnectionWith(db); this.storage.runInTransaction(() => this.eventBus.persistWithinTransaction(e));",
        FORBIDDEN_U12D_IDENTIFIERS,
      ),
    ).toEqual([
      "domain/node-launcher.ts:1:sharesConnectionWith",
      "domain/node-launcher.ts:1:runInTransaction",
      "domain/node-launcher.ts:1:persistWithinTransaction",
    ]);
    expect(scanNewExpression("startup.ts", "new NodeLauncher(deps);", "NodeLauncher")).toEqual(["startup.ts:1"]);
    expect(scanNewExpression("other.test.ts", "new SqliteNodeLauncherStorage(db);", "SqliteNodeLauncherStorage")).toEqual(["other.test.ts:1"]);
  });
});

describe("workspaces-pocg.9.57 (S14): NodeLauncher.launchNode over in-memory NodeLauncherStorage", () => {
  function setupPureLauncher(opts?: {
    panes?: { id: string; windowIndex: number; paneIndex: number; active: boolean; currentCommand: string; pid: number }[];
    commitError?: Error;
  }) {
    const rigDb = createLaunchDb();
    const composedRigRepo = composeRigRepository(rigDb);
    const rig = composedRigRepo.repository.createRig("s14-pure-rig");
    const node = composedRigRepo.repository.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", cwd: "/tmp" });

    const callOrder: string[] = [];
    const commits: NodeLaunchCommit[] = [];
    const notified: PersistedEvent[] = [];
    const killedSessions: string[] = [];
    const abandonedGenerations: (string | null)[] = [];
    let verdictSnapshot: { seatId: unknown; identity: unknown } | null = null;

    const memoryLog = makeInMemoryEventLog();
    const eventBus = new EventBus(memoryLog.log);
    eventBus.subscribe((ev) => {
      callOrder.push(`notify:${ev.type}:${String(ev.seq)}`);
      notified.push(ev);
    });

    const ledger = new InMemoryLaunchLedger();
    const generationRecords = Object.assign({}, UNAVAILABLE_SESSION_RECORDS, { tenureLedgerAvailable: () => true });
    const launchGenerations = new LaunchGenerations({
      records: generationRecords,
      ledger,
      ids: { next: () => "gen-s14-1" },
    });
    const origAbandon = launchGenerations.abandon.bind(launchGenerations);
    vi.spyOn(launchGenerations, "abandon").mockImplementation((seat, generation) => {
      abandonedGenerations.push(generation);
      origAbandon(seat, generation);
    });
    const applyHeldSpy = vi.spyOn(launchGenerations, "applyHeld");

    const storage: NodeLauncherStorage = {
      readLaunchOccupancy: () => null,
      commitNodeLaunch(input: NodeLaunchCommit): NodeLaunchCommitResult {
        callOrder.push(`commit:${input.sessionName}`);
        commits.push(input);
        if (opts?.commitError) throw opts.commitError;
        if (input.buildIdentityVerdict) {
          verdictSnapshot = input.buildIdentityVerdict("01M97CKF24ZCBW9NWK4N1T98TN");
        }
        const persistedEvent: PersistedEvent = {
          type: "node.launched",
          rigId: input.rigId,
          nodeId: input.nodeId,
          logicalId: input.logicalId,
          sessionName: input.sessionName,
          seq: 77,
          createdAt: "2026-12-07 04:30:00",
        };
        memoryLog.record(persistedEvent);
        return { sessionId: "01M97CKF24ZCBW9NWK4N1T98TN", persistedEvent };
      },
      readLaunchedSession(_rigId, nodeId, sessionId): { session: Session | undefined; binding: Binding | null } {
        callOrder.push(`read:${sessionId}`);
        const now = timeTextOf("2026-12-07 04:30:00");
        return {
          session: {
            id: sessionId,
            nodeId,
            sessionName: mintSessionName("worker@s14-pure-rig"),
            status: "running",
            resumeType: null,
            resumeToken: null,
            restorePolicy: "auto",
            lastSeenAt: null,
            createdAt: now,
            origin: "launched",
            startupStatus: "pending",
            startupCompletedAt: null,
          },
          binding: {
            id: "bind-mem-1",
            nodeId,
            attachmentType: "tmux",
            tmuxSession: mintSessionName("worker@s14-pure-rig"),
            tmuxWindow: null,
            tmuxPane: opts?.panes?.length === 1 ? must(opts.panes[0]).id : null,
            updatedAt: now,
          },
        };
      },
    };

    const tmuxAdapter = Object.assign(mockTmuxAdapter(), {
      listPanes: () => Promise.resolve(opts?.panes ?? [{ id: "%7", windowIndex: 0, paneIndex: 0, active: true, currentCommand: "claude", pid: 100 }]),
      killSession: (name: string) => {
        killedSessions.push(name);
        return Promise.resolve({ ok: true as const });
      },
    });

    const launcher = new NodeLauncher({
      storage,
      rigRepo: composedRigRepo.repository,
      launchGenerations,
      eventBus,
      tmuxAdapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
      cwdFs: nodeCwdFs,
      clock: systemClock,
    });

    return {
      rig,
      node,
      launcher,
      callOrder,
      commits,
      notified,
      killedSessions,
      abandonedGenerations,
      applyHeldSpy,
      getVerdictSnapshot: () => verdictSnapshot,
    };
  }

  it("commits via storage, notifies subscribers strictly post-commit, then reads launched session and binding", async () => {
    const fx = setupPureLauncher();
    const res = await fx.launcher.launchNode(fx.rig.id, fx.node.logicalId, {
      occupantKind: "fresh",
      freshStart: true,
      continuesConversation: false,
    });

    expect(res).toMatchObject({ ok: true });
    expect(fx.commits).toHaveLength(1);
    expect(fx.commits[0]).toMatchObject({
      rigId: fx.rig.id,
      nodeId: fx.node.id,
      logicalId: fx.node.logicalId,
      occupantKind: "fresh",
      occupantGeneration: "gen-s14-1",
      freshStart: true,
      continuesConversation: false,
    });
    expect(fx.commits[0]?.buildIdentityVerdict).toBeUndefined();
    expect(fx.callOrder).toEqual([
      `commit:${must(fx.commits[0]).sessionName}`,
      "notify:node.launched:77",
      "read:01M97CKF24ZCBW9NWK4N1T98TN",
    ]);
    expect(fx.notified).toHaveLength(1);
    expect(fx.applyHeldSpy).not.toHaveBeenCalled();
    expect(fx.abandonedGenerations).toEqual(["gen-s14-1"]);
  });

  it("passes buildIdentityVerdict callback when pane observation is unresolved", async () => {
    const fx = setupPureLauncher({ panes: [] });
    const res = await fx.launcher.launchNode(fx.rig.id, fx.node.logicalId);

    expect(res).toMatchObject({ ok: true });
    expect(fx.commits[0]?.buildIdentityVerdict).toBeTypeOf("function");
    expect(fx.getVerdictSnapshot()).toMatchObject({
      seatId: seatId(fx.rig.id, fx.node.logicalId),
      identity: { verdict: "pane_missing", reason: "pane_pid_gone" },
    });
  });

  it("on commitNodeLaunch failure: kills tmux session, never notifies subscribers, abandons generation, and returns db_error", async () => {
    const fx = setupPureLauncher({ commitError: new Error("simulated launch commit error") });
    const res = await fx.launcher.launchNode(fx.rig.id, fx.node.logicalId);

    expect(res).toEqual({
      ok: false,
      code: "db_error",
      message: "simulated launch commit error",
    });
    expect(fx.killedSessions).toHaveLength(1);
    expect(fx.notified).toEqual([]);
    expect(fx.abandonedGenerations).toEqual(["gen-s14-1"]);
  });
});

describe("workspaces-pocg.9.57 (S14): SqliteNodeLauncherStorage real-SQLite contract & rollback", () => {
  function seedLaunchDb() {
    const db = createLaunchDb();
    const composedRigRepo = composeRigRepository(db);
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const launchGenerations = testLaunchGenerations(db);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const personaLaunchWriter = new SqlitePersonaLaunchWriter(db);
    const rig = composedRigRepo.repository.createRig("s14-sql-rig");
    const node = composedRigRepo.repository.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", cwd: "/tmp" });
    const sessionName = mintSessionName("worker@s14-sql-rig");
    const storage = new SqliteNodeLauncherStorage(db, {
      sessionRecords,
      launchGenerations,
      seatWriter,
      personaLaunchWriter,
    });
    return { db, composedRigRepo, sessionRegistry, sessionRecords, launchGenerations, seatWriter, personaLaunchWriter, rig, node, sessionName, storage };
  }

  it("commits session, binding, held launch generation, identity verdict, and node.launched event atomically and reads them back", () => {
    const fx = seedLaunchDb();
    const gen = fx.launchGenerations.reserve(fx.node.id);
    expect(gen).not.toBeNull();
    expect(fx.launchGenerations.ledger.hold(fx.node.id, must(gen), {
      runtime: "claude-code",
      type: "claude_id",
      token: "held-s14-token",
    })).toBe(true);
    const committed = fx.storage.commitNodeLaunch({
      rigId: fx.rig.id,
      nodeId: fx.node.id,
      logicalId: fx.node.logicalId,
      sessionName: fx.sessionName,
      occupantKind: "initial",
      occupantGeneration: gen,
      freshStart: false,
      continuesConversation: false,
      binding: { tmuxSession: fx.sessionName, tmuxPane: "%9" },
      buildIdentityVerdict: (sessionId) => ({
        seatId: seatId(fx.rig.id, fx.node.logicalId),
        identity: identityOfVerdict(paneObservationVerdict({
          nodeId: fx.node.id,
          sessionId,
          sessionName: fx.sessionName,
          observation: { ok: false, code: "pane_missing", detail: "no panes observed" },
          clock: systemClock,
        })),
      }),
    });

    expect(committed.persistedEvent).toMatchObject({
      type: "node.launched",
      rigId: fx.rig.id,
      nodeId: fx.node.id,
      logicalId: fx.node.logicalId,
      sessionName: fx.sessionName,
    });
    expect(committed.persistedEvent.seq).toBeGreaterThan(0);

    const read = fx.storage.readLaunchedSession(fx.rig.id, fx.node.id, committed.sessionId);
    expect(read.session?.id).toBe(committed.sessionId);
    expect(read.session?.status).toBe("running");
    expect(read.session?.resumeToken).toBe("held-s14-token");
    expect(fx.launchGenerations.ledger.inFlight(fx.node.id)).toBeNull();
    expect(read.binding?.tmuxSession).toBe(fx.sessionName);
    expect(read.binding?.tmuxPane).toBe("%9");

    const evRow = fx.db.prepare("SELECT type, rig_id, node_id, created_at FROM events WHERE seq = ?").get(committed.persistedEvent.seq);
    expect(readRowField(evRow, "type")).toBe("node.launched");
    expect(readRowField(evRow, "rig_id")).toBe(fx.rig.id);
    expect(readRowField(evRow, "node_id")).toBe(fx.node.id);
    expect(readRowField(evRow, "created_at")).toBe(committed.persistedEvent.createdAt);

    const verdictCount = readRowField(
      fx.db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts WHERE node_id = ?").get(fx.node.id),
      "n",
    );
    expect(verdictCount).toBe(1);
  });

  // workspaces-3lrr (CoS ruling A, the accepted change): the launch registers through SeatWriter.registerOccupant, which checks SEAT-INV-1
  // inside the commit. A live row that appeared after the launcher's early check is refused there, and nothing of the launch is written; before,
  // the seat was left with two live rows. A parked (detached) row is superseded in the same write (workspaces-5rq6).
  const launchInput = (fx: ReturnType<typeof seedLaunchDb>) => ({
    rigId: fx.rig.id, nodeId: fx.node.id, logicalId: fx.node.logicalId, sessionName: fx.sessionName, occupantKind: "initial" as const,
    occupantGeneration: null, freshStart: false, continuesConversation: false, binding: { tmuxSession: fx.sessionName, tmuxPane: "%9" },
  });

  it("workspaces-3lrr race pin: a live row that appeared before the commit refuses the launch, and nothing is written", () => {
    const fx = seedLaunchDb();
    const live = fx.sessionRecords.registerSession(fx.node.id, mintSessionName("worker-race@s14-sql-rig"));
    expect(fx.sessionRecords.transition(live.id, "running").ok).toBe(true);
    const before = Buffer.from(fx.db.serialize());
    expect(() => fx.storage.commitNodeLaunch(launchInput(fx))).toThrow(`NodeLauncher: launch refused (seat worker already has a live session (${live.id}))`);
    expect(Buffer.from(fx.db.serialize()).equals(before)).toBe(true);
  });

  it("workspaces-5rq6 (was 3lrr's SEAT-INV-3 exception): a launch supersedes the seat's parked row and is the live row", () => {
    const fx = seedLaunchDb();
    const parked = fx.sessionRecords.registerSession(fx.node.id, mintSessionName("worker-old@s14-sql-rig"));
    expect(fx.sessionRecords.transition(parked.id, "detached").ok).toBe(true);
    const committed = fx.storage.commitNodeLaunch(launchInput(fx));
    const rows = fx.db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY created_at, id").all(fx.node.id);
    expect(rows).toEqual([{ id: parked.id, status: "superseded" }, { id: committed.sessionId, status: "running" }]);
  });

  // workspaces-5rq6: unclaim, then a plain node launch, then a host loss. Unclaim leaves the adopted row detached and clears the binding, so the
  // launcher's guard lets the launch through; node launch records no fresh-launch relation. Keeping the parked row beside the launched one made
  // the auto-rehydrate capture read two candidates for the seat and name it ambiguous.
  function unclaimThenLaunch() {
    const fx = seedLaunchDb();
    const seat = seatId(fx.rig.id, fx.node.logicalId);
    const person = mintSessionName("person-shell");
    const adopted = fx.seatWriter.registerOccupant(seat, { kind: "claimed", sessionName: person, options: { kind: "adopt", origin: "claimed" } });
    if (adopted.kind !== "registered") throw new Error(`fixture: the adoption was not registered (${adopted.kind})`);
    new SqliteRigLifecycleStorage(fx.db, fx.sessionRecords, new SqliteDiscoveryRepository(fx.db)).commitSessionDetach({
      rigId: fx.rig.id, nodeId: fx.node.id, sessionId: adopted.session.id, sessionName: person, clearBindingAndNodeClaim: true, releaseSessionClaim: false,
    });
    const committed = fx.storage.commitNodeLaunch(launchInput(fx));
    return { fx, person, adoptedId: adopted.session.id, launchedId: committed.sessionId };
  }

  it("workspaces-5rq6 RED: after unclaim and a node launch, a host-loss capture resolves the seat to the launched occupant", () => {
    const { fx, launchedId } = unclaimThenLaunch();
    // The host is lost: the startup reconcile finds the launched session dead and detaches its row before the auto-rehydrate capture
    // (snapshot-capture.ts, OF-255). With no row left running, only the parked rows' count decides.
    new SqliteReconcilerRecords(fx.db, fx.sessionRecords).detachSession({
      sessionId: launchedId, rigId: fx.rig.id, nodeId: fx.node.id, sessionName: fx.sessionName,
    });
    const rows = markDeliberateStops(fx.sessionRecords.sessionsOfRig(fx.rig.id), fx.sessionRecords.deliberatelyStoppedIdsOfRig(fx.rig.id));
    const recorded = readFreshOccupantRelations(fx.sessionRecords, new SqliteRigEventLog(fx.db), fx.rig.id);
    expect(deriveRehydrateOccupantsByNode(rows, [fx.node.id], recorded)).toEqual({ [fx.node.id]: { kind: "resolved", sessionId: launchedId } });
  });

  it("workspaces-5rq6, OF-68 F9 on the same shape: the released adopted session's name stays held against another seat's kill", () => {
    const { fx, person, adoptedId } = unclaimThenLaunch();
    const other = fx.composedRigRepo.repository.addNode(fx.rig.id, mintLogicalId("other"), { runtime: "claude-code", cwd: "/tmp" });
    expect(fx.db.prepare("SELECT status, origin FROM sessions WHERE id = ?").get(adoptedId)).toEqual({ status: "superseded", origin: "claimed" });
    expect(findSessionOwnerOtherThan(fx.sessionRecords, person, other.id, { countReleased: true, ignoreArchived: true })?.nodeId).toBe(fx.node.id);
    // The seat itself is never held off its own name.
    expect(findSessionOwnerOtherThan(fx.sessionRecords, person, fx.node.id, { countReleased: true, ignoreArchived: true })).toBeNull();
  });

  it("atomicity/rollback: when node.launched event insert aborts, session, binding, and identity verdict all roll back", () => {
    const fx = seedLaunchDb();
    const gen = fx.launchGenerations.reserve(fx.node.id);
    fx.db.exec("CREATE TRIGGER abort_launch_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'abort_launch_event'); END");

    expect(() => fx.storage.commitNodeLaunch({
      rigId: fx.rig.id,
      nodeId: fx.node.id,
      logicalId: fx.node.logicalId,
      sessionName: fx.sessionName,
      occupantKind: "initial",
      occupantGeneration: gen,
      freshStart: false,
      continuesConversation: false,
      binding: { tmuxSession: fx.sessionName, tmuxPane: "%9" },
      buildIdentityVerdict: (sessionId) => ({
        seatId: seatId(fx.rig.id, fx.node.logicalId),
        identity: identityOfVerdict(paneObservationVerdict({
          nodeId: fx.node.id,
          sessionId,
          sessionName: fx.sessionName,
          observation: { ok: false, code: "pane_missing", detail: "no panes observed" },
          clock: systemClock,
        })),
      }),
    })).toThrow("abort_launch_event");

    expect(readRowField(fx.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ?").get(fx.node.id), "n")).toBe(0);
    expect(readRowField(fx.db.prepare("SELECT COUNT(*) AS n FROM bindings WHERE node_id = ?").get(fx.node.id), "n")).toBe(0);
    expect(readRowField(fx.db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts WHERE node_id = ?").get(fx.node.id), "n")).toBe(0);
    expect(readRowField(fx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'node.launched'").get(), "n")).toBe(0);
  });
});

describe("workspaces-pocg.9.57 (S14): composeNodeLauncher 5-guard refusal order", () => {
  function bundle(db: Database.Database) {
    const composedRigRepo = composeRigRepository(db);
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const personaLaunchWriter = new SqlitePersonaLaunchWriter(db);
    const launchGenerations = testLaunchGenerations(db);
    return {
      db,
      composedRigRepo,
      sessionRegistry,
      sessionRecords,
      eventBus,
      seatWriter,
      personaLaunchWriter,
      launchGenerations,
      tmuxAdapter: mockTmuxAdapter(),
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    };
  }

  it("enforces personaLaunchWriter -> rigRepo -> sessionRegistry -> eventBus -> seatWriter refusal order", () => {
    const db = createLaunchDb();
    const foreign = createLaunchDb();
    const a = bundle(db);
    const b = bundle(foreign);

    expect(() => composeNodeLauncher(b.composedRigRepo, {
      ...a,
      personaLaunchWriter: b.personaLaunchWriter,
    })).toThrow("NodeLauncher: personaLaunchWriter must share the same db handle");

    expect(() => composeNodeLauncher(b.composedRigRepo, {
      ...a,
      sessionRegistry: b.sessionRegistry,
    })).toThrow("NodeLauncher: rigRepo must share the same db handle");

    expect(() => composeNodeLauncher(a.composedRigRepo, {
      ...a,
      sessionRegistry: b.sessionRegistry,
      eventBus: b.eventBus,
    })).toThrow("NodeLauncher: sessionRegistry must share the same db handle");

    expect(() => composeNodeLauncher(a.composedRigRepo, {
      ...a,
      eventBus: b.eventBus,
      seatWriter: b.seatWriter,
    })).toThrow("NodeLauncher: eventBus must share the same db handle");

    expect(() => composeNodeLauncher(a.composedRigRepo, {
      ...a,
      seatWriter: b.seatWriter,
    })).toThrow("NodeLauncher: seatWriter must share the same db handle");
  });

  it("workspaces-pocg.9.58: ComposedNodeLauncher attaches sharesConnectionWith at the composition edge, never on NodeLauncher.prototype", () => {
    const db = createLaunchDb();
    const foreign = createLaunchDb();
    const a = bundle(db);
    const composed = composeNodeLauncher(a.composedRigRepo, a);

    expect(composed).toBeInstanceOf(NodeLauncher);
    expect("sharesConnectionWith" in NodeLauncher.prototype).toBe(false);
    expect(composed.sharesConnectionWith(db)).toBe(true);
    expect(composed.sharesConnectionWith(foreign)).toBe(false);
    expect(composed.sharesConnectionWith(null)).toBe(false);
  });
});
