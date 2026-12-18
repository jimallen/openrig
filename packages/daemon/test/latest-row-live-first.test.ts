import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { clockFrom } from "./helpers/clock-from.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteResumeTokenFacts } from "../src/adapters/sqlite-resume-token-facts.js";
import { SqliteSeatHandoverFacts } from "../src/adapters/sqlite-seat-handover-facts.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteForkSources } from "../src/adapters/sqlite-fork-sources.js";
import { createDb } from "../src/db/connection.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
// OF-2 — every name-keyed "latest row" lookup resolves a session name live-first.
//
// Production consequence: an archived rig keeps its session rows. A rig recreated under the same seat
// name gets NEWER session rows, but a lookup that ignores the archive flag can still land on the
// archived predecessor (whichever row happens to sort last), so wake, queue ownership, fork, compaction,
// liveness and activity reads then act on a dead rig's node, runtime, cwd or resume token.
//
// Fixture shape for every row: the LIVE rig is created first and the ARCHIVED rig second, so the archived
// session row carries the NEWEST id. `ORDER BY id DESC LIMIT 1` therefore picks the archived row; only a
// live-first rule picks the live one. Live and archived nodes differ in runtime, cwd and resume token so
// each site's answer names which rig it resolved.
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { findBindingNodeLiveFirst, findLatestSessionNameMatch, isSessionNameRunning } from "./helpers/legacy-latest-session-name-match.js";
import { resolveSessionNodeId } from "../src/domain/queue-owner.js";
import { nodeRuntimeOf } from "../src/domain/workflow/workflow-projector.js";
import { discoverResumeToken } from "../src/domain/agent-images/resume-token-discovery.js";
import { listWakeSessionsBySeat } from "../src/adapters/sqlite-wake-resolve-composition.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SessionReconciler } from "../src/domain/session-reconciler.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { OperatingPostureService } from "../src/domain/rig-mode/operating-posture.js";
import { SqliteOperatingPostureRecords } from "../src/adapters/sqlite-operating-posture-records.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { terminalTransportFor } from "../src/domain/gateway/destination-resolver.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { EventBus } from "../src/domain/event-bus.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const NAME = "dev-impl@alpha";

describe("name-keyed latest-row lookups resolve a live rig before an archived one (OF-2)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let live: { nodeId: string; sessionId: string; rigId: string };
  let archived: { nodeId: string; sessionId: string; rigId: string };

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    registry = new SessionRegistry(new SqliteSessionRecords(db));

    const liveRig = rigRepo.createRig("alpha");
    const liveNode = rigRepo.addNode(liveRig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex", cwd: "/live/cwd" });
    const liveSession = registry.registerSession(liveNode.id, mintSessionName(NAME));
    // created_at is set explicitly (archived strictly newer): sessions created within one second share a
    // created_at, which would let a created_at-ordered revert pass by insertion-order accident.
    db.prepare("UPDATE sessions SET resume_token = 'LIVE-TOKEN', status = 'running', created_at = '2026-01-01 00:00:00' WHERE id = ?").run(liveSession.id);
    live = { nodeId: liveNode.id, sessionId: liveSession.id, rigId: liveRig.id };

    const oldRig = rigRepo.createRig("alpha-old");
    const oldNode = rigRepo.addNode(oldRig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code", cwd: "/archived/cwd" });
    const oldSession = registry.registerSession(oldNode.id, mintSessionName(NAME));
    db.prepare("UPDATE sessions SET resume_token = 'ARCHIVED-TOKEN', status = 'running', created_at = '2026-06-01 00:00:00' WHERE id = ?").run(oldSession.id);
    expect(rigRepo.archiveRig(oldRig.id)).toBe(true);
    archived = { nodeId: oldNode.id, sessionId: oldSession.id, rigId: oldRig.id };

    // Fixture control: the archived row really is the newest, so a bare id-DESC pick would choose it.
    expect(oldSession.id > liveSession.id).toBe(true);
  });

  afterEach(() => db.close());

  it("session-registry.currentOccupantGenerationForSession reads the live node's generation", () => {
    const liveGen = registry.currentOccupantTenure(mintNodeId(live.nodeId))?.generationUuid;
    const oldGen = registry.currentOccupantTenure(mintNodeId(archived.nodeId))?.generationUuid;
    expect(liveGen).toBeTruthy();
    expect(oldGen).toBeTruthy();
    expect(liveGen).not.toBe(oldGen);
    expect(registry.currentOccupantGenerationForSession(NAME)).toBe(liveGen);
  });

  it("session-registry.findResumeContextByName names the live node", () => {
    const ctx = registry.findResumeContextByName(NAME);
    expect(ctx?.nodeId).toBe(live.nodeId);
    expect(ctx?.sessionId).toBe(live.sessionId);
    expect(ctx?.runtime).toBe("codex");
  });

  it("queue-owner.resolveSessionNodeId (also the startup activity reader) names the live node", () => {
    expect(resolveSessionNodeId(new SqliteSessionNameLookup(db), NAME)).toBe(live.nodeId);
  });

  it("workflow-projector.nodeRuntimeOf reports the live node's runtime", () => {
    expect(nodeRuntimeOf(new SqliteWorkflowRigDirectory(db), NAME, new SqliteSessionNameLookup(db))).toBe("codex");
  });

  it("workflow runtime lookup uses the injected session lookup inside the transaction", () => {
    const lookup = new SqliteSessionNameLookup(db);
    const latest = vi.spyOn(lookup, "latest");
    const resolve = (name: string): string | null => Reflect.apply(nodeRuntimeOf, undefined, [new SqliteWorkflowRigDirectory(db), name, lookup]);
    expect(resolve(NAME)).toBe("codex");
    expect(latest).toHaveBeenCalledWith(NAME);
    expect(resolve("missing@rig")).toBeNull();
    const rollback = new Error("rollback lookup");
    expect(() => db.transaction(() => {
      db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(live.nodeId);
      expect(resolve(NAME)).toBe("pi");
      throw rollback;
    })()).toThrow(rollback);
    expect(resolve(NAME)).toBe("codex");
  });

  it("resume-token discovery refuses a lookup on another connection", () => {
    const other = createDb();
    try {
      expect(() => discoverResumeToken(new SqliteResumeTokenFacts(db, new SqliteSessionNameLookup(other)), NAME))
        .toThrow("resume-token discovery: session names must share the same database connection");
    } finally { other.close(); }
  });

  it("resume-token-discovery returns the live seat's native thread id", () => {
    const outcome = discoverResumeToken(new SqliteResumeTokenFacts(db, new SqliteSessionNameLookup(db)), NAME);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.runtime).toBe("codex");
      expect(outcome.result.nativeId).toBe("LIVE-TOKEN");
      expect(outcome.result.nodeCwd).toBe("/live/cwd");
    }
  });

  it("resume-token discovery sees uncommitted writes on its connection and rollback", () => {
    const names = new SqliteSessionNameLookup(db);
    expect(() => db.transaction(() => {
      db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("TX-TOKEN", live.sessionId);
      const result = discoverResumeToken(new SqliteResumeTokenFacts(db, names), NAME);
      expect(result.ok && result.result.nativeId).toBe("TX-TOKEN");
      throw new Error("rollback control");
    })()).toThrow("rollback control");
    const result = discoverResumeToken(new SqliteResumeTokenFacts(db, names), NAME);
    expect(result.ok && result.result.nativeId).toBe("LIVE-TOKEN");
  });

  it("both discovery adapters use their own connection and see the same transaction", () => {
    const fork = new SqliteForkSources(db, new SqliteSessionRecords(db));
    const handover = new SqliteSeatHandoverFacts(db);
    expect(() => db.transaction(() => {
      db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("TX-ADAPTER-TOKEN", live.sessionId);
      for (const result of [fork.resumeToken(NAME), handover.discoverResumeToken(NAME)]) {
        expect(result.ok && result.result.nativeId).toBe("TX-ADAPTER-TOKEN");
      }
      throw new Error("rollback control");
    })()).toThrow("rollback control");
    for (const result of [fork.resumeToken(NAME), handover.discoverResumeToken(NAME)]) {
      expect(result.ok && result.result.nativeId).toBe("LIVE-TOKEN");
    }
  });

  it("E1 adapters reuse the same lookup instance on repeated calls", () => {
    const latest = vi.spyOn(SqliteSessionNameLookup.prototype, "latest");
    try {
      const fork = new SqliteForkSources(db, new SqliteSessionRecords(db));
      const handover = new SqliteSeatHandoverFacts(db);
      fork.resumeToken(NAME); fork.resumeToken(NAME);
      handover.discoverResumeToken(NAME); handover.discoverResumeToken(NAME);
      expect(latest).toHaveBeenCalledTimes(4);
      expect(latest.mock.instances[0]).toBe(latest.mock.instances[1]);
      expect(latest.mock.instances[2]).toBe(latest.mock.instances[3]);
      expect(latest.mock.instances[0]).not.toBe(latest.mock.instances[2]);
    } finally { latest.mockRestore(); }
  });

  it("E1 adapters choose the highest session ID among duplicate live rows", () => {
    const newestId = "zzzz-e1-live-session";
    expect(newestId > live.sessionId).toBe(true);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(newestId, live.nodeId, NAME, "running", "E1-HIGHEST-ID", "2020-01-01 00:00:00");
    const fork = new SqliteForkSources(db, new SqliteSessionRecords(db));
    const handover = new SqliteSeatHandoverFacts(db);
    for (const result of [fork.resumeToken(NAME), handover.discoverResumeToken(NAME)]) {
      expect(result.ok && result.result.nativeId).toBe("E1-HIGHEST-ID");
    }
  });

  it("resume-token discovery reports a missing source", () => {
    const result = discoverResumeToken(new SqliteResumeTokenFacts(db, new SqliteSessionNameLookup(db)), "missing@alpha");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("session_not_found");
  });

  it("wake listing offers the live session first and leaves the archived one out", () => {
    const rows = listWakeSessionsBySeat(db, new SqliteSessionNameLookup(db), NAME);
    expect(rows.map((r) => r.id)).toEqual([live.sessionId]);
    expect(must(rows[0]).resumeToken).toBe("LIVE-TOKEN");
    expect(must(rows[0]).runtime).toBe("codex");
  });

  it("wake facts preserve duplicate live order and malformed stored time text", () => {
    const newest = "zzzz-wake-live-session";
    db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("damaged time", live.sessionId);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(newest, live.nodeId, NAME, "running", "NEW-TOKEN", "2020-01-01 00:00:00");
    const rows = listWakeSessionsBySeat(db, new SqliteSessionNameLookup(db), NAME);
    expect(rows.map((r) => r.id)).toEqual([newest, live.sessionId]);
    expect(rows.map((r) => r.resumeToken)).toEqual(["NEW-TOKEN", "LIVE-TOKEN"]);
    expect(rows[1]?.createdAt).toBe("damaged time");
    expect(listWakeSessionsBySeat(db, new SqliteSessionNameLookup(db), "missing@alpha")).toEqual([]);
  });

  it("wake listing delegates to the injected session-name question", () => {
    const names = new SqliteSessionNameLookup(db);
    const spy = vi.spyOn(names, "wakeSessionsBySeat");
    try {
      expect(listWakeSessionsBySeat(db, names, NAME).map((row) => row.id)).toEqual([live.sessionId]);
      expect(spy).toHaveBeenCalledExactlyOnceWith(NAME);
    } finally { spy.mockRestore(); }
  });

  it("wake listing reads uncommitted changes on its own connection and sees rollback", () => {
    const names = new SqliteSessionNameLookup(db);
    const rollback = new Error("rollback");
    expect(listWakeSessionsBySeat(db, names, NAME).map((row) => row.id)).toEqual([live.sessionId]);
    expect(() => db.transaction(() => {
      db.prepare("UPDATE sessions SET session_name = 'other' WHERE id = ?").run(live.sessionId);
      expect(listWakeSessionsBySeat(db, names, NAME).map((row) => row.id)).toEqual([archived.sessionId]);
      throw rollback;
    })()).toThrow(rollback);
    expect(listWakeSessionsBySeat(db, names, NAME).map((row) => row.id)).toEqual([live.sessionId]);
  });

  it("agent-images fork source mirrors the live seat's launch shape", () => {
    expect(new SqliteForkSources(db, new SqliteSessionRecords(db)).source(NAME)?.cwd).toBe("/live/cwd");
    expect(new SqliteForkSources(db, new SqliteSessionRecords(db)).source(NAME)?.runtime).toBe("codex");
  });

  it("activity store refuses a session-name lookup from another connection", () => {
    const other = createDb();
    try {
      expect(() => new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(other))).toThrow("AgentActivityStore: session names must share the same database connection");
    } finally { other.close(); }
  });

  it("agent-activity-store.resolveSession names the live node and session", () => {
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)) });
    const resolved = store.resolveSession({ sessionName: NAME });
    expect(resolved?.nodeId).toBe(live.nodeId);
    expect(resolved?.sessionId).toBe(live.sessionId);
    expect(resolved?.rigId).toBe(live.rigId);
  });

  it("activity session lookup observes uncommitted changes and rollback", () => {
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)) });
    expect(store.resolveSession({ sessionName: NAME })?.sessionId).toBe(live.sessionId);
    expect(() => db.transaction(() => {
      db.prepare("UPDATE sessions SET session_name = ? WHERE id = ?").run("other@alpha", live.sessionId);
      expect(store.resolveSession({ sessionName: NAME })?.sessionId).toBe(archived.sessionId);
      throw new Error("rollback control");
    })()).toThrow("rollback control");
    expect(store.resolveSession({ sessionName: NAME })?.sessionId).toBe(live.sessionId);
    expect(store.resolveSession({ sessionName: "missing@alpha" })).toBeNull();
  });

  it("claim-service session-name fallback maps to the live node", () => {
    const svc = Object.create(SessionReconciler.prototype) as { sessionNames: SqliteSessionNameLookup; resolveNodeIdForSessionName(n: string): string | null };
    svc.sessionNames = new SqliteSessionNameLookup(db);
    expect(svc.resolveNodeIdForSessionName(NAME)).toBe(live.nodeId);
  });

  it("workflow seat-liveness probe judges the live seat, not the archived one", () => {
    // Live seat has exited; the archived predecessor is (stale) 'running'.
    db.prepare("UPDATE sessions SET status = 'exited' WHERE id = ?").run(live.sessionId);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessionNames = new SqliteSessionNameLookup(db);
    const latest = vi.spyOn(sessionNames, "latest");
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), sessionNames, hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus, queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true }) });
    const probe = Reflect.get(runtime, "seatLivenessCheck") as (ref: string) => { alive: boolean; reason?: string };
    expect(probe(NAME)).toEqual({ alive: false, reason: "session_status_exited" });
    expect(latest).toHaveBeenCalledWith(NAME);
    expect(probe("missing@rig")).toEqual({ alive: false, reason: "no_session_with_this_name" });
    latest.mockImplementationOnce(() => { throw new Error("unavailable"); });
    expect(probe(NAME)).toEqual({ alive: true });
  });

  it("seat-attention-reconciler latest-session lookup names the live node", () => {
    const svc = Object.create(SeatAttentionReconciler.prototype) as { deps: unknown; findLatestSessionByName(n: string): { nodeId: string; rigId: string; runtime: string | null } | null };
    svc.deps = { startupFacts: new SqliteSeatStartupFacts(db) };
    const found = svc.findLatestSessionByName(NAME);
    expect(found?.nodeId).toBe(live.nodeId);
    expect(found?.rigId).toBe(live.rigId);
    expect(found?.runtime).toBe("codex");
  });

  it("rig-lifecycle fallback validation judges the live seat's status", async () => {
    db.prepare("UPDATE sessions SET status = 'exited' WHERE id = ?").run(live.sessionId);
    const svc = Object.create(RigLifecycleService.prototype) as { sessionRecords: SqliteSessionRecords; validateFallbackDestination(d: string, t: Set<string>): Promise<{ code: string } | null> };
    svc.sessionRecords = new SqliteSessionRecords(db);
    // Target set names the ARCHIVED node: judged against the archived row this would be 'fallback_in_target'.
    const failure = await svc.validateFallbackDestination(NAME, new Set([archived.nodeId]));
    expect(failure?.code).toBe("fallback_not_running");
  });

  it("session-transport session meta (runtime, node) comes from the live seat", () => {
    const svc = Object.create(SessionTransport.prototype) as { db: Database.Database; sessionNames: SqliteSessionNameLookup; getSessionMeta(n: string): { runtime: string | null; nodeId: string | null; resumeToken: string | null } };
    svc.db = db;
    svc.sessionNames = new SqliteSessionNameLookup(db);
    const meta = svc.getSessionMeta(NAME);
    expect(meta.nodeId).toBe(live.nodeId);
    expect(meta.runtime).toBe("codex");
    expect(meta.resumeToken).toBe("LIVE-TOKEN");
    const rollback = new Error("rollback");
    expect(svc.getSessionMeta(NAME).nodeId).toBe(live.nodeId);
    expect(() => db.transaction(() => {
      db.prepare("UPDATE sessions SET session_name = 'other' WHERE id = ?").run(live.sessionId);
      expect(svc.getSessionMeta(NAME).nodeId).toBe(archived.nodeId);
      throw rollback;
    })()).toThrow(rollback);
    expect(svc.getSessionMeta(NAME).nodeId).toBe(live.nodeId);
  });

  it("operating-posture infers the working folder from the live seat", () => {
    const svc = Object.create(OperatingPostureService.prototype) as { records: SqliteOperatingPostureRecords; sessionNames: SqliteSessionNameLookup; inferenceSignals(ctx: unknown, dest: string | null): { cwd: string | null } };
    svc.records = new SqliteOperatingPostureRecords(db);
    svc.sessionNames = new SqliteSessionNameLookup(db);
    expect(svc.inferenceSignals({}, NAME).cwd).toBe("/live/cwd");
    expect(() => db.transaction(() => {
      db.prepare("UPDATE sessions SET session_name = ? WHERE id = ?").run("other@alpha", live.sessionId);
      expect(svc.inferenceSignals({}, NAME).cwd).toBe("/archived/cwd");
      throw new Error("rollback control");
    })()).toThrow("rollback control");
    expect(svc.inferenceSignals({}, NAME).cwd).toBe("/live/cwd");
    expect(svc.inferenceSignals({}, "missing@alpha").cwd).toBeNull();
  });

  it("a partial schema without rigs/nodes still answers with the newest row (pre-topology fixtures)", () => {
    const bare = createDb();
    bare.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT)");
    bare.prepare("INSERT INTO sessions VALUES ('01A', 'n1', 'x@y'), ('01B', 'n2', 'x@y')").run();
    expect(findLatestSessionNameMatch(bare, "x@y")?.node_id).toBe("n2");
    expect(findLatestSessionNameMatch(bare, "absent@y")).toBeNull();
    bare.close();
  });

  it("isSessionNameRunning judges the live seat: a stale running archived row cannot vouch for a stopped live seat", () => {
    expect(isSessionNameRunning(db, NAME)).toBe(true);
    db.prepare("UPDATE sessions SET status = 'exited' WHERE id = ?").run(live.sessionId);
    expect(isSessionNameRunning(db, NAME)).toBe(false);
    expect(isSessionNameRunning(db, "nobody@nowhere")).toBe(false);
  });

  it("queue terminal-transport check follows the live seat's binding, not an archived tmux binding", () => {
    // Live seat attaches externally (no tmux); the archived predecessor had a tmux binding.
    seedSeatBinding(registry, mintNodeId(archived.nodeId), { tmuxSession: NAME });
    seedSeatBinding(registry, mintNodeId(live.nodeId), { attachmentType: "external_cli", externalSessionName: mintSessionName("ext") });
    // workspaces-egy6.14: the queue's check is terminalTransportFor over the seat context's port.
    expect(terminalTransportFor(NAME, new SqliteSeatReader(db))).toBe(false);
  });

  it("with two live rigs holding the name, the NEWEST live row answers (not the oldest, not an archived one)", () => {
    const newerRig = rigRepo.createRig("alpha-2");
    const newerNode = rigRepo.addNode(newerRig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex", cwd: "/newer/cwd" });
    registry.registerSession(newerNode.id, mintSessionName(NAME));
    expect(resolveSessionNodeId(new SqliteSessionNameLookup(db), NAME)).toBe(newerNode.id);
    expect(nodeRuntimeOf(new SqliteWorkflowRigDirectory(db), NAME, new SqliteSessionNameLookup(db))).toBe("codex");
  });
});

describe("claim-service binding lookup is live-first (OF-2)", () => {
  const BOUND = "dev-impl@alpha";
  function resolve(db: Database.Database): string | null {
    const svc = Object.create(SessionReconciler.prototype) as { sessionNames: SqliteSessionNameLookup; resolveNodeIdForSessionName(n: string): string | null };
    svc.sessionNames = new SqliteSessionNameLookup(db);
    return svc.resolveNodeIdForSessionName(BOUND);
  }
  function seed(archivedFirst: boolean) {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const make = (rigName: string, archive: boolean) => {
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
      registry.registerSession(node.id, mintSessionName(BOUND));
      seedSeatBinding(registry, node.id, { tmuxSession: BOUND });
      if (archive) expect(rigRepo.archiveRig(rig.id)).toBe(true);
      return node.id;
    };
    const first = archivedFirst ? make("alpha-old", true) : make("alpha", false);
    const second = archivedFirst ? make("alpha", false) : make("alpha-old", true);
    return { db, liveNodeId: archivedFirst ? second : first, archivedNodeId: archivedFirst ? first : second };
  }

  it("uses the binding before session history, then falls back when bindings are absent", () => {
    const { db, liveNodeId, archivedNodeId } = seed(true);
    try {
      db.prepare("UPDATE sessions SET session_name = 'other' WHERE node_id = ?").run(liveNodeId);
      expect(new SqliteSessionNameLookup(db).latest(BOUND)?.nodeId).toBe(archivedNodeId);
      expect(resolve(db)).toBe(liveNodeId);
      db.prepare("DELETE FROM bindings WHERE tmux_session = ?").run(BOUND);
      expect(resolve(db)).toBe(archivedNodeId);
    } finally { db.close(); }
  });

  it("queue resolution sees uncommitted changes on its own connection and rollback restores the live answer", () => {
    const { db, liveNodeId, archivedNodeId } = seed(true);
    const lookup = new SqliteSessionNameLookup(db);
    const rollback = new Error("rollback");
    try {
      expect(resolveSessionNodeId(lookup, BOUND)).toBe(liveNodeId);
      expect(() => db.transaction(() => {
        db.prepare("UPDATE sessions SET session_name = 'other' WHERE node_id = ?").run(liveNodeId);
        expect(resolveSessionNodeId(lookup, BOUND)).toBe(archivedNodeId);
        throw rollback;
      })()).toThrow(rollback);
      expect(resolveSessionNodeId(lookup, BOUND)).toBe(liveNodeId);
    } finally { db.close(); }
  });

  it("a recreated live rig's binding wins over the archived predecessor's older binding", () => {
    const { db, liveNodeId, archivedNodeId } = seed(true);
    expect(liveNodeId).not.toBe(archivedNodeId);
    expect(resolve(db)).toBe(liveNodeId);
    db.close();
  });

  it("the live binding wins when the archived rig's binding is the newer one", () => {
    const { db, liveNodeId } = seed(false);
    expect(resolve(db)).toBe(liveNodeId);
    db.close();
  });
});

describe("running-seat lookups by session name with the archived rig created FIRST (OF-2)", () => {
  const BOUND = "dev-impl@alpha";
  function seed() {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const make = (rigName: string, archive: boolean, pane: string) => {
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
      const session = registry.registerSession(node.id, mintSessionName(BOUND));
      db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(session.id);
      seedSeatBinding(registry, node.id, { tmuxSession: BOUND, tmuxPane: pane });
      if (archive) expect(rigRepo.archiveRig(rig.id)).toBe(true);
      return node.id;
    };
    const archivedNodeId = make("alpha-old", true, "%9");
    const liveNodeId = make("alpha", false, "%1");
    return { db, archivedNodeId, liveNodeId };
  }

  it("session-transport absence probe targets the live running seat, not the archived one", () => {
    const { db, liveNodeId, archivedNodeId } = seed();
    expect(liveNodeId).not.toBe(archivedNodeId);
    const svc = Object.create(SessionTransport.prototype) as { sessionNames: SqliteSessionNameLookup; absenceProbeTarget(n: string): { nodeId: string; pane: string | null } | undefined };
    svc.sessionNames = new SqliteSessionNameLookup(db);
    const target = svc.absenceProbeTarget(BOUND);
    expect(target?.nodeId).toBe(liveNodeId);
    expect(target?.pane).toBe("%1");
    db.close();
  });

  it("with two live rigs bound to the name, the newest binding answers deterministically", () => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const bind = (rigName: string) => {
      const node = rigRepo.addNode(rigRepo.createRig(rigName).id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
      registry.registerSession(node.id, mintSessionName(BOUND));
      seedSeatBinding(registry, node.id, { tmuxSession: BOUND });
      return node.id;
    };
    bind("alpha-a");
    const newer = bind("alpha-b");
    expect(findBindingNodeLiveFirst(db, BOUND)).toBe(newer);
    db.close();
  });
});
