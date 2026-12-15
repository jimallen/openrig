// workspaces-pocg.9.55 (S12, U12d Slice 1): AST/source census pinning ZERO connection-sharing,
// raw-transaction, or persistWithinTransaction seams in domain/reconciler.ts, plus shared
// InMemoryReconcilerRecords / SqliteReconcilerRecords contract, atomicity, post-commit notify
// order, pure in-memory Reconciler execution, guard order, and exact instance forwarding pins.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeReconciler, SqliteReconcilerRecords } from "../src/adapters/sqlite-reconciler-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import {
  Reconciler,
  type ArchivedActiveSession,
  type ReconcileRigSession,
  type ReconcilerRecords,
  type SessionDetachTarget,
} from "../src/domain/reconciler.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionProbe } from "../src/adapters/tmux.js";
import type { SessionLifecycle } from "../src/domain/seat-terminal.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { isInactiveSessionStatus } from "../src/domain/session-status.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "../src");
const RECONCILER_FILE = path.join(SRC_DIR, "domain/reconciler.ts");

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

function scanU12dIdentifiers(rel: string, src: string): string[] {
  const hits: string[] = [];
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && FORBIDDEN_U12D_IDENTIFIERS.has(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${rel}:${String(line)}:${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function scanDirectReconcilerConstructions(rel: string, src: string): string[] {
  const hits: string[] = [];
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Reconciler") {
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

function createReconcileDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);
  return db;
}

function makeTerminal(probeSession: (name: string) => Promise<SessionProbe>): SessionLifecycle {
  return Object.assign(mockTmuxAdapter(), {
    probeSession,
    hasSession: async (name: string) => (await probeSession(name)).state === "present",
  });
}

interface ContractHarness {
  readonly records: ReconcilerRecords;
  readonly activeRigId: RigId;
  readonly archivedRigId: RigId;
  readonly activeSessionId: string;
  readonly archivedSessionId: string;
  readonly activeTarget: SessionDetachTarget;
  readonly archivedTarget: SessionDetachTarget;
  statusOf(sessionId: string): string;
  unarchiveRig(rigId: RigId): void;
  detachedEventCount(): number;
}

class InMemoryReconcilerRecords implements ReconcilerRecords {
  private seq = 0;
  readonly archivedRigs: Set<RigId> = new Set();
  readonly sessions: Map<string, { id: string; rigId: RigId; nodeId: ReturnType<typeof mintNodeId>; sessionName: ReturnType<typeof mintSessionName>; status: string }> = new Map();
  readonly events: PersistedEvent[] = [];

  listRigSessions(rigId: RigId): readonly ReconcileRigSession[] {
    return [...this.sessions.values()]
      .filter((s) => s.rigId === rigId)
      .map((s) => ({ id: s.id, nodeId: s.nodeId, sessionName: s.sessionName, status: s.status }));
  }

  listActiveArchivedSessions(rigId?: RigId): readonly ArchivedActiveSession[] {
    return [...this.sessions.values()]
      .filter((s) => this.archivedRigs.has(s.rigId) && !isInactiveSessionStatus(s.status) && (rigId === undefined || s.rigId === rigId))
      .map((s) => ({ id: s.id, nodeId: s.nodeId, sessionName: s.sessionName, rigId: s.rigId }));
  }

  detachSession(target: SessionDetachTarget): PersistedEvent {
    const row = this.sessions.get(target.sessionId);
    if (row) row.status = "detached";
    const ev: PersistedEvent = {
      seq: ++this.seq,
      createdAt: "2026-12-07T02:40:00.000Z",
      type: "session.detached",
      rigId: target.rigId,
      nodeId: target.nodeId,
      sessionName: target.sessionName,
    };
    this.events.push(ev);
    return ev;
  }

  detachArchivedSessionIfStillActive(target: SessionDetachTarget): PersistedEvent | null {
    const row = this.sessions.get(target.sessionId);
    if (!row || !this.archivedRigs.has(row.rigId) || isInactiveSessionStatus(row.status)) {
      return null;
    }
    return this.detachSession(target);
  }
}

function makeInMemoryHarness(): ContractHarness {
  const store = new InMemoryReconcilerRecords();
  const activeRigId = mintRigId("rig-live");
  const archivedRigId = mintRigId("rig-arch");
  const activeNodeId = mintNodeId("node-live");
  const archivedNodeId = mintNodeId("node-arch");
  const activeName = mintSessionName("live@rig-live");
  const archivedName = mintSessionName("arch@rig-arch");
  store.sessions.set("sess-live", { id: "sess-live", rigId: activeRigId, nodeId: activeNodeId, sessionName: activeName, status: "running" });
  store.sessions.set("sess-arch", { id: "sess-arch", rigId: archivedRigId, nodeId: archivedNodeId, sessionName: archivedName, status: "running" });
  store.archivedRigs.add(archivedRigId);
  return {
    records: store,
    activeRigId,
    archivedRigId,
    activeSessionId: "sess-live",
    archivedSessionId: "sess-arch",
    activeTarget: { sessionId: "sess-live", rigId: activeRigId, nodeId: activeNodeId, sessionName: activeName },
    archivedTarget: { sessionId: "sess-arch", rigId: archivedRigId, nodeId: archivedNodeId, sessionName: archivedName },
    statusOf: (id) => store.sessions.get(id)?.status ?? "",
    unarchiveRig: (rigId) => { store.archivedRigs.delete(rigId); },
    detachedEventCount: () => store.events.filter((e) => e.type === "session.detached").length,
  };
}

function makeSqliteHarness(): ContractHarness {
  const db = createReconcileDb();
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRecords = new SqliteSessionRecords(db);
  const registry = new SessionRegistry(sessionRecords);
  const activeRig = rigRepo.createRig("rig-live");
  const archivedRig = rigRepo.createRig("rig-arch");
  const activeNode = rigRepo.addNode(activeRig.id, mintLogicalId("live"), { role: "worker" });
  const archivedNode = rigRepo.addNode(archivedRig.id, mintLogicalId("arch"), { role: "worker" });
  const activeName = mintSessionName("live@rig-live");
  const archivedName = mintSessionName("arch@rig-arch");
  const activeSession = registry.registerSession(activeNode.id, activeName);
  const archivedSession = registry.registerSession(archivedNode.id, archivedName);
  forceSessionStatus(registry, activeSession.id, "running");
  forceSessionStatus(registry, archivedSession.id, "running");
  rigRepo.archiveRig(archivedRig.id);
  const records = new SqliteReconcilerRecords(db, sessionRecords);
  return {
    records,
    activeRigId: activeRig.id,
    archivedRigId: archivedRig.id,
    activeSessionId: activeSession.id,
    archivedSessionId: archivedSession.id,
    activeTarget: { sessionId: activeSession.id, rigId: activeRig.id, nodeId: activeNode.id, sessionName: activeName },
    archivedTarget: { sessionId: archivedSession.id, rigId: archivedRig.id, nodeId: archivedNode.id, sessionName: archivedName },
    statusOf: (id) => {
      const row = db.prepare("SELECT status FROM sessions WHERE id = ?").get(id);
      if (typeof row !== "object" || row === null) return "";
      const s: unknown = Reflect.get(row, "status");
      return typeof s === "string" ? s : "";
    },
    unarchiveRig: (rigId) => { rigRepo.unarchiveRig(rigId); },
    detachedEventCount: () => {
      const row = db.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'session.detached'").get();
      if (typeof row !== "object" || row === null) return 0;
      const c: unknown = Reflect.get(row, "c");
      return typeof c === "number" ? c : 0;
    },
  };
}

describe("workspaces-pocg.9.55 (S12, U12d Slice 1): Reconciler boundary census", () => {
  it("positive control: AST scanner catches every U12d identifier and direct Reconciler construction", () => {
    const planted = `
      interface Bad { sharesConnectionWith(h: unknown): boolean; isConnectionSharedBy(p: unknown): boolean; runTransaction<T>(fn: () => T): T; }
      function bad(r: Bad, bus: { persistWithinTransaction(e: unknown): void }) { r.runTransaction(() => bus.persistWithinTransaction({})); }
      const x = new Reconciler();
    `;
    expect(scanU12dIdentifiers("planted.ts", planted)).toEqual([
      "planted.ts:2:sharesConnectionWith",
      "planted.ts:2:isConnectionSharedBy",
      "planted.ts:2:runTransaction",
      "planted.ts:3:persistWithinTransaction",
      "planted.ts:3:runTransaction",
      "planted.ts:3:persistWithinTransaction",
    ]);
    expect(scanDirectReconcilerConstructions("planted.ts", planted)).toEqual(["planted.ts:4"]);
    expect(scanU12dIdentifiers("clean.ts", "export const ok = 1;")).toEqual([]);
    expect(scanDirectReconcilerConstructions("clean.ts", "export const ok = composeReconciler();")).toEqual([]);
  });

  it("domain/reconciler.ts holds zero connection-sharing, raw-transaction, or persistWithinTransaction seams", () => {
    const src = fs.readFileSync(RECONCILER_FILE, "utf8");
    expect(scanU12dIdentifiers("domain/reconciler.ts", src)).toEqual([]);
  });

  it("packages/daemon/src/ constructs Reconciler only inside adapters/sqlite-reconciler-records.ts", () => {
    const hits = collectTsFiles(SRC_DIR)
      .filter((f) => path.relative(SRC_DIR, f) !== path.join("adapters", "sqlite-reconciler-records.ts"))
      .flatMap((f) => scanDirectReconcilerConstructions(path.relative(SRC_DIR, f), fs.readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});

describe("refused reconcile detach", () => {
  it.each(["active", "archived"] as const)("does not append a %s detach when the write is refused", (kind) => {
    const h = makeSqliteHarness();
    const write = vi.spyOn(SqliteSeatWriter.prototype, "detachSessionRow").mockReturnValue({ kind: "refused", reason: "fixture refusal" });
    try {
      try {
        if (kind === "active") h.records.detachSession(h.activeTarget);
        else h.records.detachArchivedSessionIfStillActive(h.archivedTarget);
      } catch { /* a refused write may be reported to the caller */ }
      expect(h.detachedEventCount()).toBe(0);
    } finally { write.mockRestore(); }
  });
});

describe.each([
  { name: "InMemoryReconcilerRecords", make: makeInMemoryHarness },
  { name: "SqliteReconcilerRecords", make: makeSqliteHarness },
])("ReconcilerRecords port contract ($name)", ({ make }) => {
  it("lists rig/archived sessions in camelCase domain shape and commits atomic detach + archived re-check", () => {
    const h = make();
    expect(h.records.listRigSessions(h.activeRigId).map((s) => s.id)).toEqual([h.activeSessionId]);

    const archivedAll = h.records.listActiveArchivedSessions();
    expect(archivedAll).toEqual([{
      id: h.archivedSessionId,
      nodeId: h.archivedTarget.nodeId,
      sessionName: h.archivedTarget.sessionName,
      rigId: h.archivedRigId,
    }]);
    expect(h.records.listActiveArchivedSessions(h.archivedRigId)).toEqual(archivedAll);
    expect(h.records.listActiveArchivedSessions(h.activeRigId)).toEqual([]);

    const ev = h.records.detachSession(h.activeTarget);
    expect(ev.type).toBe("session.detached");
    if (ev.type === "session.detached") {
      expect(ev.rigId).toBe(h.activeRigId);
    }
    expect(h.statusOf(h.activeSessionId)).toBe("detached");
    expect(h.detachedEventCount()).toBe(1);

    // Second archived detach returns null once unarchived (race precondition), with zero extra writes/events.
    h.unarchiveRig(h.archivedRigId);
    expect(h.records.detachArchivedSessionIfStillActive(h.archivedTarget)).toBeNull();
    expect(h.statusOf(h.archivedSessionId)).toBe("running");
    expect(h.detachedEventCount()).toBe(1);
  });

  it("detachArchivedSessionIfStillActive commits once and is idempotent on repeat", () => {
    const h = make();
    const first = h.records.detachArchivedSessionIfStillActive(h.archivedTarget);
    expect(first?.type).toBe("session.detached");
    if (first?.type === "session.detached") {
      expect(first.rigId).toBe(h.archivedRigId);
    }
    expect(h.statusOf(h.archivedSessionId)).toBe("detached");
    expect(h.detachedEventCount()).toBe(1);

    expect(h.records.detachArchivedSessionIfStillActive(h.archivedTarget)).toBeNull();
    expect(h.detachedEventCount()).toBe(1);
  });
});

describe("Reconciler atomicity, post-commit notify order, and pure in-memory execution", () => {
  it("runs Reconciler purely in memory without SQLite and invokes broadcast.notify strictly after commit", async () => {
    const h = makeInMemoryHarness();
    const order: string[] = [];
    const wrappedRecords: ReconcilerRecords = {
      listRigSessions: (rigId) => h.records.listRigSessions(rigId),
      listActiveArchivedSessions: (rigId) => h.records.listActiveArchivedSessions(rigId),
      detachSession: (target) => {
        const ev = h.records.detachSession(target);
        order.push(`commit:${target.sessionId}:${h.statusOf(target.sessionId)}`);
        return ev;
      },
      detachArchivedSessionIfStillActive: (target) => {
        const ev = h.records.detachArchivedSessionIfStillActive(target);
        order.push(`commitArchived:${target.sessionId}:${ev ? "committed" : "null"}`);
        return ev;
      },
    };
    const notified: PersistedEvent[] = [];
    const reconciler = new Reconciler({
      records: wrappedRecords,
      broadcast: {
        notify: (ev) => {
          order.push(`notify:${ev.type}`);
          notified.push(ev);
        },
      },
      tmuxAdapter: makeTerminal(() => Promise.resolve({ state: "absent" })),
    });

    const liveRes = await reconciler.reconcile(h.activeRigId);
    expect(liveRes).toEqual({ checked: 1, detached: 1, errors: [] });
    const archRes = await reconciler.reconcileArchivedRigs(h.archivedRigId);
    expect(archRes).toEqual({ checked: 1, detached: 1, errors: [] });
    expect(order).toEqual([
      `commit:${h.activeSessionId}:detached`,
      "notify:session.detached",
      `commitArchived:${h.archivedSessionId}:committed`,
      "notify:session.detached",
    ]);
    expect(notified).toHaveLength(2);
  });

  it("post-commit notify observes committed detached status + event row outside any transaction (both reconcile and reconcileArchivedRigs)", async () => {
    const db = createReconcileDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRecords = new SqliteSessionRecords(db);
    const registry = new SessionRegistry(sessionRecords);
    const eventBus = new EventBus(new SqliteRigEventLog(db));

    const liveRig = rigRepo.createRig("post-live");
    const liveNode = rigRepo.addNode(liveRig.id, mintLogicalId("w1"), { role: "worker" });
    const liveSess = registry.registerSession(liveNode.id, mintSessionName("w1@post-live"));
    forceSessionStatus(registry, liveSess.id, "running");

    const archRig = rigRepo.createRig("post-arch");
    const archNode = rigRepo.addNode(archRig.id, mintLogicalId("w2"), { role: "worker" });
    const archSess = registry.registerSession(archNode.id, mintSessionName("w2@post-arch"));
    forceSessionStatus(registry, archSess.id, "running");
    rigRepo.archiveRig(archRig.id);

    const observed: { sessionId: string; status: string; inTransaction: boolean; persisted: boolean }[] = [];
    eventBus.subscribe((ev) => {
      if (ev.type !== "session.detached") return;
      const targetId = ev.rigId === liveRig.id ? liveSess.id : archSess.id;
      const sRow = db.prepare("SELECT status FROM sessions WHERE id = ?").get(targetId);
      const eRow = db.prepare("SELECT seq FROM events WHERE seq = ?").get(ev.seq);
      const rawStatus: unknown = typeof sRow === "object" && sRow !== null ? Reflect.get(sRow, "status") : "";
      const status = typeof rawStatus === "string" ? rawStatus : "";
      observed.push({
        sessionId: targetId,
        status,
        inTransaction: db.inTransaction,
        persisted: eRow !== undefined,
      });
    });

    const reconciler = composeReconciler(db, {
      sessionRecords,
      eventBus,
      tmuxAdapter: makeTerminal(() => Promise.resolve({ state: "absent" })),
    });
    expect(await reconciler.reconcile(liveRig.id)).toEqual({ checked: 1, detached: 1, errors: [] });
    expect(await reconciler.reconcileArchivedRigs(archRig.id)).toEqual({ checked: 1, detached: 1, errors: [] });
    expect(observed).toEqual([
      { sessionId: liveSess.id, status: "detached", inTransaction: false, persisted: true },
      { sessionId: archSess.id, status: "detached", inTransaction: false, persisted: true },
    ]);
  });

  it("rolls back markDetached and emits zero notifications when event persistence fails in reconcileArchivedRigs", async () => {
    const db = createReconcileDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRecords = new SqliteSessionRecords(db);
    const registry = new SessionRegistry(sessionRecords);
    const eventBus = new EventBus(new SqliteRigEventLog(db));

    const archRig = rigRepo.createRig("rollback-arch");
    const node = rigRepo.addNode(archRig.id, mintLogicalId("w1"), { role: "worker" });
    const sess = registry.registerSession(node.id, mintSessionName("w1@rollback-arch"));
    forceSessionStatus(registry, sess.id, "running");
    rigRepo.archiveRig(archRig.id);

    const notified: PersistedEvent[] = [];
    eventBus.subscribe((e) => notified.push(e));

    db.exec("DROP TABLE events");
    db.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))");

    const reconciler = composeReconciler(db, {
      sessionRecords,
      eventBus,
      tmuxAdapter: makeTerminal(() => Promise.resolve({ state: "absent" })),
    });
    const res = await reconciler.reconcileArchivedRigs(archRig.id);
    expect(res.detached).toBe(0);
    expect(res.errors).toHaveLength(1);
    expect(notified).toHaveLength(0);
    expect(registry.getSessionsForRig(archRig.id)[0]?.status).toBe("running");
  });
});

describe("composeReconciler SQLite edge guards, refusal order, and exact forwarding", () => {
  it("enforces sessionRecords before eventBus with verbatim texts and forwards the exact sessionRecords instance", async () => {
    const db = createReconcileDb();
    const other = createReconcileDb();
    const sessionRecords = new SqliteSessionRecords(db);
    const otherSessionRecords = new SqliteSessionRecords(other);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const otherEventBus = new EventBus(new SqliteRigEventLog(other));
    const tmuxAdapter = makeTerminal(() => Promise.resolve({ state: "absent" }));

    // Direct adapter constructor refuses split sessionRecords.
    expect(() => new SqliteReconcilerRecords(db, otherSessionRecords)).toThrow(
      "Reconciler: sessionRecords must share the same db handle",
    );
    // Individual composeReconciler refusals.
    expect(() => composeReconciler(db, { sessionRecords: otherSessionRecords, eventBus, tmuxAdapter })).toThrow(
      "Reconciler: sessionRecords must share the same db handle",
    );
    expect(() => composeReconciler(db, { sessionRecords, eventBus: otherEventBus, tmuxAdapter })).toThrow(
      "Reconciler: eventBus must share the same db handle",
    );
    // Pairwise order: when BOTH are mismatched, sessionRecords refusal wins.
    expect(() => composeReconciler(db, { sessionRecords: otherSessionRecords, eventBus: otherEventBus, tmuxAdapter })).toThrow(
      "Reconciler: sessionRecords must share the same db handle",
    );

    // Same-DB control + exact sessionRecords instance forwarding.
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(sessionRecords);
    const rig = rigRepo.createRig("fwd-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("w1"), { role: "worker" });
    const sess = registry.registerSession(node.id, mintSessionName("w1@fwd-rig"));
    forceSessionStatus(registry, sess.id, "running");

    const sessionsSpy = vi.spyOn(sessionRecords, "sessionsOfRig");
    const detachSpy = vi.spyOn(sessionRecords, "markDetached");
    const reconciler = composeReconciler(db, { sessionRecords, eventBus, tmuxAdapter });
    const res = await reconciler.reconcile(rig.id);
    expect(res).toEqual({ checked: 1, detached: 1, errors: [] });
    expect(sessionsSpy).toHaveBeenCalledWith(rig.id);
    expect(detachSpy).toHaveBeenCalledWith(sess.id);
  });
});
