import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { clockReading } from "./helpers/clock-reading.js";
// workspaces-gukv1: MessageStore.recordHopPause and every sibling read-then-write transaction in
// sqlite-outbox-entries.ts must acquire SQLite's write lock up front (BEGIN IMMEDIATE) so a
// concurrent WAL writer honors busy_timeout instead of failing immediately with SQLITE_BUSY_SNAPSHOT.
//
// Without BEGIN IMMEDIATE, when a concurrent WAL writer commits between a transaction's initial
// SELECT (or cold-cache PRAGMA table_info read) and its subsequent UPDATE/INSERT, SQLite rejects
// the deferred read->write upgrade immediately with SQLITE_BUSY_SNAPSHOT without honoring
// busy_timeout. For recordHopPause, MessagePump.walkSeat catches and logs it, leaving the paused
// row with attempts = 1 permanently — reproducing the nightly failure in
// consumer-pump-crash.real.test.ts:219 ({ ack_evidence: "superseded", attempts: 1 } vs 0).
import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb, isSqliteBusyError } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { composeQueueRepository, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { SqliteWorkflowProjectionCommitter } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteWorkflowRuntimeCommitter } from "../src/adapters/sqlite-workflow-runtime-committer.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { WorkflowInstanceStore } from "../src/domain/workflow/workflow-instance-store.js";
import { WorkflowStepTrailLog } from "../src/domain/workflow/workflow-step-trail-log.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { composeEdgContinuationService } from "../src/adapters/sqlite-edg-continuation-composition.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { messageId, type GateLookup, type LastHop, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import { MessageObligations } from "../src/domain/seat-messaging/pump-ports.js";
import { watchdogWakeObligation } from "../src/domain/watchdog-delivery-status.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";

describe("workspaces-gukv1: outbox read-then-write transactions hold BEGIN IMMEDIATE under concurrent WAL writers", () => {
  const dirs: string[] = [];
  const dbs: Database.Database[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function openSeededWalDb() {
    const dir = mkdtempSync(join(tmpdir(), "gukv1-hop-pause-busy-"));
    dirs.push(dir);
    const dbPath = join(dir, "d.sqlite");
    const c1 = createDb(dbPath);
    dbs.push(c1);
    migrate(c1, ALL_MIGRATIONS);
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(c1));
    const rig = rigs.createRig("r1");
    const seat = "dev1@r1";
    const node = rigs.addNode(rig.id, mintLogicalId("dev1"), { role: "worker", runtime: "claude-code" });
    const sessions = new SessionRegistry(new SqliteSessionRecords(c1));
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(seat)).id, "running");
    seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: seat });
    const generation = must(sessions.currentOccupantGenerationForSession(seat));
    const c2 = createDb(dbPath);
    dbs.push(c2);
    c1.pragma("busy_timeout = 5000");
    // busy_timeout = 0 on the concurrent writer so it fails immediately if c1 already holds BEGIN IMMEDIATE;
    // under BEGIN DEFERRED c2 commits between c1's initial read and write and poisons c1's snapshot (SQLITE_BUSY_SNAPSHOT).
    c2.pragma("busy_timeout = 0");
    return { dbPath, c1, c2, seat, nodeId: node.id, generation };
  }

  /** Intercept the first matching read inside a transaction on c1 and commit a real concurrent write on c2. */
  function proxyWithConcurrentWrite(
    c1: Database.Database,
    c2: Database.Database,
    nodeId: ReturnType<RigRepository["addNode"]>["id"],
    seat: string,
    matchSql: string,
  ) {
    let interloperAttempted = false;
    let interloperBlockedByWriteLock = false;
    const fireInterloper = () => {
      if (interloperAttempted) return;
      interloperAttempted = true;
      try {
        const s2 = new SessionRegistry(new SqliteSessionRecords(c2));
        forceSessionStatus(s2, s2.registerSession(nodeId, mintSessionName(seat)).id, "running");
      } catch (err) {
        if (isSqliteBusyError(err)) interloperBlockedByWriteLock = true;
        else throw err;
      }
    };
    const origPrepare = c1.prepare.bind(c1);
    const proxied = new Proxy(c1, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = origPrepare(sql);
            if (target.inTransaction && !interloperAttempted && sql.includes(matchSql)) {
              const origGet = stmt.get.bind(stmt);
              stmt.get = (...args: unknown[]) => {
                const res = origGet(...args);
                fireInterloper();
                return res;
              };
              const origAll = stmt.all.bind(stmt);
              stmt.all = (...args: unknown[]) => {
                const res = origAll(...args);
                fireInterloper();
                return res;
              };
            }
            return stmt;
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value === "function") {
          return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
        }
        return value;
      },
    });
    return {
      proxied,
      stats: () => ({ interloperAttempted, interloperBlockedByWriteLock }),
    };
  }

  it("recordHopPause acquires the write lock before SELECT attempts so a concurrent relaunch cannot poison its snapshot", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const store = new MessageStore(c1);
    const id = messageId("guard-watchdog-bound-1");
    store.accept(
      { messageClass: "content", id, seat, sender: "watchdog@system", body: "stand by", occupantGeneration: generation },
      targetNode.node(nodeId),
    );
    const head = must(store.headOf(seat));
    expect(store.claimAttempts([head], Date.now() + 60_000)).not.toBeNull();
    expect((c1.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = ?").get(id) as { attempts: number }).attempts).toBe(1);

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT attempts FROM outbox_entries");
    new MessageStore(proxied).recordHopPause(id, "seat_stopped", Date.now() + 80);

    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect(c1.prepare("SELECT attempts, message_pause_reason FROM outbox_entries WHERE outbox_id = ?").get(id)).toEqual({
      attempts: 0,
      message_pause_reason: "seat_stopped",
    });
  });

  it("MessagePump + watchdogWakeObligation: a paused generation-bound wake superseded after a concurrent relaunch ends with attempts: 0 (not 1)", async () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();

    const jobs = new SqliteWatchdogJobs(c1, systemClock);
    const { jobId } = jobs.register({
      policy: "periodic-reminder",
      specYaml: JSON.stringify({ target: { session: seat }, message: "stand by" }),
      targetSession: seat,
      intervalSeconds: 60,
      registeredBySession: "test@rig",
      targetGenerationUuid: generation,
    });

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT attempts FROM outbox_entries");
    const store = new MessageStore(proxied);
    const outbox = new OutboxHandler(c1);
    const records = new SqliteSessionRecords(c1);
    const obligations = new MessageObligations();
    obligations.register("guard-watchdog-", watchdogWakeObligation({
      outbox,
      targetGenerationOf: (jid) => jobs.getById(jid)?.targetGeneration ?? null,
      liveGenerationOf: (s) => records.currentGenerationOfSessionName(s),
    }));

    const gate: SeatGate = {
      version: 1,
      lookup: (): Promise<GateLookup> => Promise.resolve({ kind: "not_seen" }),
    };
    const hop: LastHop = {
      attempt: () => Promise.resolve({ kind: "paused", reason: "seat_stopped" }),
    };

    const logged: string[] = [];
    let now = 1_700_000_000_000;
    const pump = new MessagePump({
      store,
      ports: { gateFor: () => gate, hopFor: () => hop },
      directory: {
        fate: () => ({
          kind: "live",
          nodeId,
          occupantGeneration: records.currentGenerationOfSessionName(seat),
          conversation: null,
        }),
      },
      held: { status: () => "lifted" },
      senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "unused" }) },
      obligations,
      clock: { now: () => instantOf(new Date(now)) },
      timing: { tickMs: 40, pauseRecheckMs: 80, backoffMs: [60_000] },
      log: (line) => { logged.push(line); },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });

    const id = messageId(`guard-watchdog-${jobId}`);
    store.accept(
      { messageClass: "content", id, seat, sender: "watchdog@system", body: "stand by", auditPointer: jobId, occupantGeneration: generation },
      targetNode.node(nodeId),
    );

    await pump.tick();

    if (stats().interloperBlockedByWriteLock) {
      const s2 = new SessionRegistry(new SqliteSessionRecords(c2));
      forceSessionStatus(s2, s2.registerSession(nodeId, mintSessionName(seat)).id, "running");
    }

    now += 40;
    await pump.tick();

    const row = c1.prepare("SELECT message_state, ack_evidence, attempts FROM outbox_entries WHERE outbox_id = ?").get(id);
    expect(row).toEqual({ message_state: "undeliverable", ack_evidence: "superseded", attempts: 0 });
    expect(logged).toEqual([]);
  });

  it("OutboxHandler.atomically holds BEGIN IMMEDIATE so an outer read-then-retain cannot downgrade inner retain to DEFERRED", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seed = new OutboxHandler(c1);
    const id = "gukv1-atomically-1";
    seed.record({ outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "hello", messageClass: "content" }, targetNode.node(nodeId));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM outbox_entries WHERE outbox_id");
    const outbox = new OutboxHandler(proxied);
    outbox.atomically(() => {
      const prior = must(outbox.getById(id));
      outbox.retain(
        { outboxId: id, senderSession: prior.senderSession, destinationSession: prior.destinationSession, body: prior.body, messageClass: "content" },
        { nodeId, session: seat, occupant: "occ-1", pane: "%1" },
        true,
      );
    });

    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect(must(seed.getById(id)).deliveryState).toBe("retained");
  });

  it("OutboxHandler.claimDelivery holds BEGIN IMMEDIATE before reading existing row state", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seed = new OutboxHandler(c1);
    const id = "gukv1-claim-delivery-1";
    seed.record({ outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "hello", messageClass: "content" }, targetNode.node(nodeId));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM outbox_entries WHERE outbox_id");
    const custody = new OutboxHandler(proxied).claimDelivery([id], "direct");

    expect(custody).not.toBeNull();
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect(must(seed.getById(id)).deliveryState).toBe("sending");
  });

  it("OutboxHandler.countAttempt holds BEGIN IMMEDIATE before SELECT attempts", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seed = new OutboxHandler(c1);
    const id = "gukv1-count-attempt-1";
    seed.record({ outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "hello", messageClass: "content" }, targetNode.node(nodeId));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT attempts FROM outbox_entries");
    new OutboxHandler(proxied).countAttempt(id);

    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect((c1.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = ?").get(id) as { attempts: number }).attempts).toBe(1);
  });

  it("OutboxHandler.retain holds BEGIN IMMEDIATE before SELECT existing row", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seed = new OutboxHandler(c1);
    const id = "gukv1-retain-1";
    seed.record({ outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "hello", messageClass: "content" }, targetNode.node(nodeId));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM outbox_entries WHERE outbox_id");
    const retained = new OutboxHandler(proxied).retain(
      { outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "hello", messageClass: "content" },
      { nodeId, session: seat, occupant: "occ-1", pane: "%1" },
    );

    expect(retained.deliveryState).toBe("retained");
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("OutboxHandler.claimNativeGroup holds BEGIN IMMEDIATE before SELECT existing row", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seed = new OutboxHandler(c1);
    const id = "gukv1-native-group-1";
    seed.record({ outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "hello", messageClass: "content" }, targetNode.node(nodeId));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM outbox_entries WHERE outbox_id");
    const claims = new OutboxHandler(proxied).claimNativeGroup({
      rows: [{ id, nonce: "nonce-1" }],
      writtenAt: parseInstant("2026-12-17T05:00:00.000Z"),
      transcriptPath: null,
      senderSession: "lead@r1",
      destinationSession: seat,
      body: "hello",
      identityProvenance: null,
      messageClass: "content",
      nodeId,
      committed: false,
    });

    expect(claims).toEqual([{ id, nonce: "nonce-1", created: false }]);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("OutboxHandler.completeNativeWrites holds BEGIN IMMEDIATE before cold-cache PRAGMA table_info read", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seed = new OutboxHandler(c1);
    const id = "gukv1-complete-native-1";
    seed.record({ outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "hello", messageClass: "content" }, targetNode.node(nodeId));
    const custody = must(seed.claimDelivery([id], "wake"));
    expect(seed.claimNative(id, "nonce-2", "2026-12-17T05:00:00.000Z", null, custody)).toBe(true);

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "PRAGMA table_info(outbox_entries)");
    // Fresh OutboxHandler whose nativeColumns cache is cold so completeNativeWrite issues PRAGMA table_info inside the tx.
    new OutboxHandler(proxied).completeNativeWrites([id]);

    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect(must(seed.getById(id)).ackEvidence).toBe("native_written");
  });

  it("MessageStore.claimAttempts holds BEGIN IMMEDIATE before cold-cache PRAGMA table_info read", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id = messageId("gukv1-claim-attempts-1");
    seed.accept({ messageClass: "content", id, seat, sender: "lead@r1", body: "hello", occupantGeneration: generation }, targetNode.node(nodeId));
    const head = must(seed.headOf(seat));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "PRAGMA table_info(outbox_entries)");
    // Fresh MessageStore whose gateFamilyColumnPresent cache is false so claimAttemptRow issues PRAGMA table_info inside the tx.
    const custody = new MessageStore(proxied).claimAttempts([head], Date.now() + 60_000);

    expect(custody).not.toBeNull();
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect((c1.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = ?").get(id) as { attempts: number }).attempts).toBe(1);
  });

  it("MessageStore.releaseClaim holds BEGIN IMMEDIATE before SELECT attempts", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id = messageId("gukv1-release-claim-1");
    seed.accept({ messageClass: "content", id, seat, sender: "lead@r1", body: "hello", occupantGeneration: generation }, targetNode.node(nodeId));
    expect(seed.claimAttempts([must(seed.headOf(seat))], Date.now() + 60_000)).not.toBeNull();

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT attempts FROM outbox_entries");
    new MessageStore(proxied).releaseClaim(id);

    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect((c1.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = ?").get(id) as { attempts: number }).attempts).toBe(0);
  });

  it("MessageStore.expireUnknown holds BEGIN IMMEDIATE before SELECT delivery_state", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id = messageId("gukv1-expire-unknown-1");
    seed.accept({ messageClass: "content", id, seat, sender: "lead@r1", body: "hello", occupantGeneration: generation }, targetNode.node(nodeId));
    expect(seed.claimAttempts([must(seed.headOf(seat))], Date.now() + 60_000)).not.toBeNull();
    const deadlineMs = 1_700_000_001_000;
    seed.recordUnknown(id, deadlineMs);

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT delivery_state AS state FROM outbox_entries");
    const expired = new MessageStore(proxied).expireUnknown(id, deadlineMs + 1_000, "deadline_expired");

    expect(expired).toBe(true);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect(must(new OutboxHandler(c1).getById(id)).deliveryState).toBe("indeterminate");
  });

  it("MessageStore.recordReceived holds BEGIN IMMEDIATE before SELECT attempts", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id = messageId("gukv1-record-received-1");
    seed.accept({ messageClass: "content", id, seat, sender: "lead@r1", body: "hello", occupantGeneration: generation }, targetNode.node(nodeId));
    expect(seed.claimAttempts([must(seed.headOf(seat))], Date.now() + 60_000)).not.toBeNull();
    const nonce = must(seed.nonceOf(id));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT attempts, message_parts, message_parts_done FROM outbox_entries");
    const recordedAt = parseInstant("2026-12-17T05:00:00.000Z");
    const ok = new MessageStore(proxied).recordReceived({ id, nonce, recordedAt, recordedAtText: recordedAt }, 1);

    expect(ok).toBe(true);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect((c1.prepare("SELECT message_state FROM outbox_entries WHERE outbox_id = ?").get(id) as { message_state: string }).message_state).toBe("received");
  });

  it("MessageStore.handOverFromRetiringOccupant holds BEGIN IMMEDIATE before reading attempted rows", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id = messageId("gukv1-handover-1");
    seed.accept({ messageClass: "content", id, seat, sender: "lead@r1", body: "hello", occupantGeneration: generation }, targetNode.node(nodeId));
    expect(seed.claimAttempts([must(seed.headOf(seat))], Date.now() + 60_000)).not.toBeNull();
    const nonceBefore = must(seed.nonceOf(id));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT outbox_id AS id, class AS messageClass FROM outbox_entries");
    const result = new MessageStore(proxied).handOverFromRetiringOccupant(
      seat,
      parseInstant("2026-12-17T05:00:00.000Z"),
      "retire-tag-1",
      targetNode.node(nodeId),
    );

    expect(result.reissued).toEqual([id]);
    expect(must(seed.nonceOf(id))).not.toBe(nonceBefore);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // R48 F001–F003 + outer-wrapper census: every external db.transaction(...)
  // that encloses an outbox / message-store read-then-write must acquire
  // BEGIN IMMEDIATE so inner .immediate() transactions are not downgraded to
  // SAVEPOINT inside an outer BEGIN DEFERRED.
  // ───────────────────────────────────────────────────────────────────────────

  function makeQueueWithOutbox(db: Database.Database) {
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const outbox = new OutboxHandler(db);
    queueRepo.attachOutbox(outbox, new DbSeatDirectory(db, { nodeOfGeneration: () => null }));
    return { bus, queueRepo, outbox };
  }

  function seedEdgContinuationFixture(db: Database.Database, seat: string, opts?: { asyncStep?: boolean }) {
    const { bus, queueRepo, outbox } = makeQueueWithOutbox(db);
    const edgGraphStore = new SqliteEdgGraphStore(db);
    const errors: unknown[] = [];
    const transport = stubOf<SessionTransport>({
      send: () => Promise.resolve({ ok: false, error: "simulated_send_failure", sessionName: seat, sent: false }),
    });
    const svc = composeEdgContinuationService({
      db,
      queueRepo,
      edgGraphStore,
      sessionTransport: transport,
      clock: clockFrom(() => parseInstant("2026-12-17T06:00:00.000Z")),
      onError: (_ctx, err) => { errors.push(err); },
    });
    return { bus, queueRepo, outbox, edgGraphStore, svc, errors, asyncStep: opts?.asyncStep ?? false };
  }

  it("F001a SqliteReplacementReturns.settle holds BEGIN IMMEDIATE before reading replacement_returns", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id = messageId("gukv1-f001-settle");
    seed.accept({ messageClass: "content", id, seat, sender: "lead@r1", body: "hello", occupantGeneration: generation }, targetNode.node(nodeId));
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM outbox_entries WHERE outbox_id");
    const returns = new SqliteReplacementReturns(proxied);
    const store = new MessageStore(proxied);
    returns.settle(
      { id, seat, sender: "lead@r1", target: targetNode.node(nodeId), generation, verdict: "absent" },
      () => {
        if (!new OutboxHandler(proxied).getById(id)) return false;
        return store.recordUndeliverable(id, "target gone", null, parseInstant("2026-12-17T05:00:00.000Z"), "seat_gone");
      },
      () => "no_return_path",
    );
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect((c1.prepare("SELECT state FROM replacement_returns WHERE sender = 'lead@r1'").get() as { state: string }).state).toBe("sealed");
  });

  it("F001b SqliteReplacementReturns.sweep holds BEGIN IMMEDIATE before reading open cohorts", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id1 = messageId("gukv1-f001-sweep-1");
    const id2 = messageId("gukv1-f001-sweep-2");
    seed.accept({ messageClass: "content", id: id1, seat, sender: "lead@r1", body: "m1", occupantGeneration: generation }, targetNode.node(nodeId));
    seed.accept({ messageClass: "content", id: id2, seat, sender: "lead@r1", body: "m2", occupantGeneration: generation }, targetNode.node(nodeId));
    // Settle id1 while id2 is still pending so the cohort stays open; then settle id2 directly so sweep seals it.
    new SqliteReplacementReturns(c1).settle(
      { id: id1, seat, sender: "lead@r1", target: targetNode.node(nodeId), generation, verdict: "absent" },
      () => seed.recordUndeliverable(id1, "gone", null, parseInstant("2026-12-17T05:00:00.000Z"), "seat_gone"),
      () => "no_return_path",
    );
    expect(seed.recordUndeliverable(id2, "gone", null, parseInstant("2026-12-17T05:01:00.000Z"), "seat_gone")).toBe(true);

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT cohort_key, sender, seal FROM replacement_returns WHERE state = 'open'");
    new SqliteReplacementReturns(proxied).sweep(() => "no_return_path");
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect((c1.prepare("SELECT state FROM replacement_returns WHERE sender = 'lead@r1'").get() as { state: string }).state).toBe("sealed");
  });

  it("F001c SqliteReplacementReturns.settleWithoutReturn holds BEGIN IMMEDIATE wrapping MessageStore.recordReceived", () => {
    const { c1, c2, seat, nodeId, generation } = openSeededWalDb();
    const seed = new MessageStore(c1);
    const id = messageId("gukv1-f001-settle-without-return");
    seed.accept({ messageClass: "content", id, seat, sender: "lead@r1", body: "hello", occupantGeneration: generation }, targetNode.node(nodeId));
    expect(seed.claimAttempts([must(seed.headOf(seat))], Date.now() + 60_000)).not.toBeNull();
    const nonce = must(seed.nonceOf(id));

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT attempts, message_parts, message_parts_done FROM outbox_entries");
    const store = new MessageStore(proxied);
    const returns = new SqliteReplacementReturns(proxied);
    const recordedAt = parseInstant("2026-12-17T05:00:00.000Z");
    const ok = returns.settleWithoutReturn(
      id,
      () => store.recordReceived({ id, nonce, recordedAt, recordedAtText: recordedAt }, 1),
      () => "no_return_path",
    );
    expect(ok).toBe(true);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
    expect((c1.prepare("SELECT message_state FROM outbox_entries WHERE outbox_id = ?").get(id) as { message_state: string }).message_state).toBe("received");
  });

  it("F002 composeMessageLedger.acceptMessage holds BEGIN IMMEDIATE across outbox.getById -> outbox.record", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM outbox_entries WHERE outbox_id");
    const outbox = new OutboxHandler(proxied);
    const ledger = composeMessageLedger(proxied, outbox);
    const res = ledger.accept(
      {
        messageClass: "content",
        id: messageId("gukv1-f002-ledger-accept"),
        seat,
        sender: "lead@r1",
        body: "ledger message",
        identityProvenance: "seat_token",
      },
      targetNode.node(nodeId),
    );
    expect(res.kind).toBe("accepted");
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("F003 sqliteQueuePorts unitOfWork.execute holds BEGIN IMMEDIATE wrapping outbox.getById -> outbox.claimDelivery", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedOutbox = new OutboxHandler(c1);
    const id = "outbox-gukv1-f003-uow";
    seedOutbox.record(
      { outboxId: id, senderSession: "lead@r1", destinationSession: seat, body: "wake", messageClass: "content" },
      targetNode.node(nodeId),
    );
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM outbox_entries WHERE outbox_id");
    const outbox = new OutboxHandler(proxied);
    const ports = sqliteQueuePorts(proxied);
    const custody = ports.unitOfWork.execute(() => {
      const cand = must(outbox.getById(id));
      return outbox.claimDelivery([cand.outboxId], "wake");
    });
    expect(custody).not.toBeNull();
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W1 SqliteMissionControlWriteStore.applyClosure holds BEGIN IMMEDIATE wrapping stageWakeIntent -> outbox.retain", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedQ = makeQueueWithOutbox(c1).queueRepo;
    const created = await seedQ.create({ sourceSession: "lead@r1", destinationSession: seat, body: "work", nudge: false });

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM queue_items WHERE qitem_id");
    const { bus, queueRepo } = makeQueueWithOutbox(proxied);
    const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(proxied));
    const store = new SqliteMissionControlWriteStore({ db: proxied, eventBus: bus, queueRepo, actionLog });
    const outcome = store.applyClosure(
      { verb: "handoff", qitemId: created.qitemId, actorSession: "lead@r1", destinationSession: seat, body: "next step" },
      clockReading(() => parseInstant("2026-12-17T06:00:00.000Z")),
    );
    expect(outcome.ok).toBe(true);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W2 SqliteWorkflowProjectionCommitter.commitLinearProjection holds BEGIN IMMEDIATE wrapping stageWakeIntent -> outbox.retain", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedQ = makeQueueWithOutbox(c1).queueRepo;
    const cur = await seedQ.create({ sourceSession: "lead@r1", destinationSession: seat, body: "step 1", nudge: false });
    const seedInst = new WorkflowInstanceStore(new SqliteWorkflowInstances(c1), clockFrom(() => new Date())).create({
      workflowName: "wf-lin",
      workflowVersion: "1.0.0",
      currentStepId: "s1",
      initialFrontier: [cur.qitemId],
      createdBySession: "lead@r1",
    });

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM queue_items WHERE qitem_id");
    const { queueRepo } = makeQueueWithOutbox(proxied);
    const committer = new SqliteWorkflowProjectionCommitter(
      proxied,
      queueRepo,
      new WorkflowInstanceStore(new SqliteWorkflowInstances(proxied), clockFrom(() => new Date())),
      new WorkflowStepTrailLog(new SqliteWorkflowStepTrails(proxied)),
    );
    const nextId = mintQitemId("qitem-gukv1-w2-next");
    const res = committer.commitLinearProjection(() => ({
      instanceId: seedInst.instanceId,
      currentPacketId: cur.qitemId,
      actorSession: seat,
      identityProvenance: null,
      closePacket: { state: "done", closureReason: "handed_off_to", closureTarget: seat, transitionNote: "done" },
      nextPacket: {
        qitemId: nextId,
        sourceSession: seat,
        destinationSession: seat,
        body: "step 2",
        priority: "routine",
        tier: "work",
        tags: [],
        chainOfRecord: [],
        identityProvenance: null,
        nudge: true,
        projectedEvent: {
          type: "workflow.next_qitem_projected",
          instanceId: seedInst.instanceId,
          nextQitemId: nextId,
          nextOwner: seat,
          nextStepId: "s2",
        },
      },
      trailEntry: {
        stepId: "s1",
        stepRole: "worker",
        closedAt: parseInstant("2026-12-17T06:00:00.000Z"),
        closureReason: "handoff",
        closureEvidence: {},
        nextQitemId: nextId,
      },
      frontierUpdate: {
        nextFrontier: [nextId],
        nextStatus: "active",
        bumpHopCount: true,
        lastContinuationDecision: {},
        completedAt: null,
        currentStepId: "s2",
        expectedVersion: 0,
      },
      stepClosedEvent: {
        type: "workflow.step_closed",
        instanceId: seedInst.instanceId,
        stepId: "s1",
        closureReason: "handoff",
        actorSession: seat,
        priorQitemId: cur.qitemId,
      },
      terminalEvent: null,
    }));
    expect(res.createdPackets).toHaveLength(1);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W3 SqliteWorkflowProjectionCommitter.commitDependencyGraphProjection holds BEGIN IMMEDIATE wrapping stageWakeIntent -> outbox.retain", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedQ = makeQueueWithOutbox(c1).queueRepo;
    const cur = await seedQ.create({ sourceSession: "lead@r1", destinationSession: seat, body: "dag step 1", nudge: false });
    const seedInst = new WorkflowInstanceStore(new SqliteWorkflowInstances(c1), clockFrom(() => new Date())).create({
      workflowName: "wf-dag",
      workflowVersion: "1.0.0",
      currentStepId: "s1",
      initialFrontier: [cur.qitemId],
      createdBySession: "lead@r1",
    });

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM queue_items WHERE qitem_id");
    const { queueRepo } = makeQueueWithOutbox(proxied);
    const committer = new SqliteWorkflowProjectionCommitter(
      proxied,
      queueRepo,
      new WorkflowInstanceStore(new SqliteWorkflowInstances(proxied), clockFrom(() => new Date())),
      new WorkflowStepTrailLog(new SqliteWorkflowStepTrails(proxied)),
    );
    const nextId = mintQitemId("qitem-gukv1-w3-next");
    const res = committer.commitDependencyGraphProjection(() => ({
      instanceId: seedInst.instanceId,
      currentPacketId: cur.qitemId,
      actorSession: seat,
      identityProvenance: null,
      closePacket: { state: "done", closureReason: "handed_off_to", closureTarget: seat, transitionNote: "done" },
      removeCurrentFrontierBinding: false,
      nextPackets: [{
        qitemId: nextId,
        sourceSession: seat,
        destinationSession: seat,
        body: "dag step 2",
        priority: "routine",
        tier: "work",
        tags: [],
        chainOfRecord: [],
        identityProvenance: null,
        nudge: true,
        projectedEvent: {
          type: "workflow.next_qitem_projected",
          instanceId: seedInst.instanceId,
          nextQitemId: nextId,
          nextOwner: seat,
          nextStepId: "s2",
        },
      }],
      nextFrontier: [nextId],
      decidePostWrite: () => ({
        nextStatus: "active",
        currentStepId: "s2",
        completedAt: null,
        terminalEvent: null,
      }),
      frontierMeta: {
        bumpHopCount: true,
        expectedVersion: 0,
        lastContinuationDecision: {},
      },
      trailEntry: {
        stepId: "s1",
        stepRole: "worker",
        closedAt: parseInstant("2026-12-17T06:00:00.000Z"),
        closureReason: "handoff",
        closureEvidence: {},
        nextQitemId: nextId,
      },
      stepClosedEvent: {
        type: "workflow.step_closed",
        instanceId: seedInst.instanceId,
        stepId: "s1",
        closureReason: "handoff",
        actorSession: seat,
        priorQitemId: cur.qitemId,
      },
    }));
    expect(res.createdPackets).toHaveLength(1);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W4 SqliteWorkflowRuntimeCommitter.commitResume holds BEGIN IMMEDIATE wrapping stageWakeIntent -> outbox.retain", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedQ = makeQueueWithOutbox(c1).queueRepo;
    const cur = await seedQ.create({ sourceSession: "lead@r1", destinationSession: seat, body: "entry", nudge: false });
    const seedInst = new WorkflowInstanceStore(new SqliteWorkflowInstances(c1), clockFrom(() => new Date())).create({
      workflowName: "wf-res",
      workflowVersion: "1.0.0",
      currentStepId: "s1",
      initialFrontier: [cur.qitemId],
      createdBySession: "lead@r1",
    });

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT");
    const { queueRepo } = makeQueueWithOutbox(proxied);
    const committer = new SqliteWorkflowRuntimeCommitter(
      proxied,
      queueRepo,
      new WorkflowInstanceStore(new SqliteWorkflowInstances(proxied), clockFrom(() => new Date())),
      new WorkflowStepTrailLog(new SqliteWorkflowStepTrails(proxied)),
    );
    const redriveId = mintQitemId("qitem-gukv1-w4-redrive");
    const res = committer.commitResume(() => ({
      instanceId: seedInst.instanceId,
      actorSession: "lead@r1",
      identityProvenance: null,
      expectedVersion: 0,
      instanceStatus: "active",
      redrivePacket: {
        qitemId: redriveId,
        sourceSession: "lead@r1",
        destinationSession: seat,
        body: "resumed",
        priority: "routine",
        tier: "work",
        tags: [],
      },
      closeExceptionPackets: [],
      frontierUpdate: {
        nextFrontier: [redriveId],
        decideCurrentStepId: () => "s1",
        resumeCount: 1,
        hopsBaseline: 0,
      },
      keepalive: { targetSession: seat },
      event: {
        type: "workflow.resumed",
        instanceId: seedInst.instanceId,
        workflowName: "wf-res",
        stepId: "s1",
        resumedBy: "lead@r1",
        decision: null,
        resumeCount: 1,
      },
    }));
    expect(res.createdPacket.qitemId).toBe(redriveId);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W5 SqliteWorkflowRuntimeCommitter.commitRoute holds BEGIN IMMEDIATE wrapping stageWakeIntent -> outbox.retain", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedQ = makeQueueWithOutbox(c1).queueRepo;
    const cur = await seedQ.create({ sourceSession: "lead@r1", destinationSession: seat, body: "route-src", nudge: false });
    const seedInst = new WorkflowInstanceStore(new SqliteWorkflowInstances(c1), clockFrom(() => new Date())).create({
      workflowName: "wf-route",
      workflowVersion: "1.0.0",
      currentStepId: "s1",
      initialFrontier: [cur.qitemId],
      createdBySession: "lead@r1",
    });

    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM queue_items WHERE qitem_id");
    const { queueRepo } = makeQueueWithOutbox(proxied);
    const committer = new SqliteWorkflowRuntimeCommitter(
      proxied,
      queueRepo,
      new WorkflowInstanceStore(new SqliteWorkflowInstances(proxied), clockFrom(() => new Date())),
      new WorkflowStepTrailLog(new SqliteWorkflowStepTrails(proxied)),
    );
    const routedId = mintQitemId("qitem-gukv1-w5-routed");
    const res = committer.commitRoute(() => ({
      instanceId: seedInst.instanceId,
      oldPacketId: cur.qitemId,
      actorSession: "lead@r1",
      toSession: seat,
      identityProvenance: null,
      expectedVersion: 0,
      instanceStatus: "active",
      closeOldPacket: { packetState: "done", closureReason: "handed_off_to", transitionNote: "routed" },
      newPacket: {
        qitemId: routedId,
        sourceSession: "lead@r1",
        destinationSession: seat,
        body: "routed",
        priority: "routine",
        tier: "work",
        tags: [],
        chainOfRecord: [],
      },
      nextFrontier: [routedId],
      decideCurrentStepId: () => "s1",
      keepalivePacketScoped: false,
      event: {
        type: "workflow.routing_table_changed",
        rigName: "r1",
        cause: "manual",
        instanceId: seedInst.instanceId,
        stepId: "s1",
        from: seat,
        to: seat,
      },
    }));
    expect(res.createdPacket.qitemId).toBe(routedId);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W6 SqliteEdgContinuationCommitter.commitHandoffWithContinuation holds BEGIN IMMEDIATE", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedQ = makeQueueWithOutbox(c1).queueRepo;
    const src = await seedQ.create({ sourceSession: "lead@r1", destinationSession: seat, body: "edg-src", nudge: false });
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT * FROM queue_items WHERE qitem_id");
    const { svc } = seedEdgContinuationFixture(proxied, seat);
    const out = svc.handoffWithContinuation({
      mode: "handoff",
      qitemId: src.qitemId,
      fromSession: "lead@r1",
      toSession: seat,
      body: "review me",
      onReceipt: {
        version: 1,
        label: "gukv1-cont",
        nodes: [{
          id: "s1",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "seat.send", to: seat, message: "done" },
        }],
      },
    });
    expect(out.continuation.status).toBe("active");
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W7 SqliteEdgContinuationCommitter.commitDurableFallbackWake holds BEGIN IMMEDIATE", () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT");
    const { svc } = seedEdgContinuationFixture(proxied, seat);
    const out = svc.recordIndeterminateCrossHostWake({
      sourceQitemId: mintQitemId("qitem-gukv1-w7-src"),
      fromSession: seat,
      toSession: "peer@r2",
      hostId: "host-b",
      successorId: mintQitemId("qitem-gukv1-w7-succ"),
      detail: "timed out",
    });
    expect(out.fallbackWakeQitemId).toBeTruthy();
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W8 SqliteEdgContinuationCommitter.abortContinuationWithFallbackInTransaction holds BEGIN IMMEDIATE", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedH = seedEdgContinuationFixture(c1, seat);
    const src = await seedH.queueRepo.create({ sourceSession: seat, destinationSession: seat, body: "w8-src", nudge: false });
    const attached = seedH.svc.handoffWithContinuation({
      mode: "handoff",
      qitemId: src.qitemId,
      fromSession: seat,
      toSession: seat,
      body: "w8-work",
      onReceipt: {
        version: 1,
        label: "gukv1-cont",
        nodes: [{
          id: "s1",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "seat.send", to: seat, message: "done" },
        }],
      },
    });
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT");
    const { svc } = seedEdgContinuationFixture(proxied, seat);
    expect(svc.abortContinuationWithFallback(attached.continuation.graphId, "aborted", "manual")).toBe(true);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W9 SqliteEdgContinuationCommitter.evaluateAndClaimInTransaction holds BEGIN IMMEDIATE", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedH = seedEdgContinuationFixture(c1, seat);
    const src = await seedH.queueRepo.create({ sourceSession: seat, destinationSession: seat, body: "w9-src", nudge: false });
    const attached = seedH.svc.handoffWithContinuation({
      mode: "handoff",
      qitemId: src.qitemId,
      fromSession: seat,
      toSession: seat,
      body: "w9-work",
      onReceipt: {
        version: 1,
        label: "gukv1-cont",
        nodes: [{
          id: "s1",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "seat.send", to: seat, message: "done" },
        }],
      },
    });
    // Close with "failed" so guard misses and evaluateAndClaimInTransaction stages fallback wake inside its txn.
    seedH.queueRepo.update({ qitemId: attached.continuation.rootQitemId, actorSession: seat, state: "failed" });
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT");
    const { svc, errors } = seedEdgContinuationFixture(proxied, seat);
    await svc.onQueueItemClosed(attached.continuation.rootQitemId);
    expect(errors).toEqual([]);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });

  it("W10 SqliteEdgContinuationCommitter.recoverInterruptedClaimsInTransaction holds BEGIN IMMEDIATE", async () => {
    const { c1, c2, seat, nodeId } = openSeededWalDb();
    const seedH = seedEdgContinuationFixture(c1, seat);
    const src = await seedH.queueRepo.create({ sourceSession: seat, destinationSession: seat, body: "w10-src", nudge: false });
    const attached = seedH.svc.handoffWithContinuation({
      mode: "handoff",
      qitemId: src.qitemId,
      fromSession: seat,
      toSession: seat,
      body: "w10-work",
      onReceipt: {
        version: 1,
        label: "gukv1-cont",
        nodes: [{
          id: "s1",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "seat.send", to: seat, message: "done" },
        }],
      },
    });
    // Insert an in-flight claimed execution so reconcileActiveContinuations runs recoverInterruptedClaimsInTransaction.
    seedH.edgGraphStore.insertExecutionIfAbsent({
      executionId: "exec-gukv1-w10",
      graphId: attached.continuation.graphId,
      nodeId: "s1",
      attempt: 1,
      status: { kind: "running" },
      exitCode: null,
      stdoutTail: null,
      stderrTail: null,
      spillPath: null,
      receiptHash: "",
      startedAt: timeTextOf(parseInstant("2026-12-17T05:00:00.000Z")),
      finishedAt: null,
    });
    const { proxied, stats } = proxyWithConcurrentWrite(c1, c2, nodeId, seat, "SELECT");
    const { svc, errors } = seedEdgContinuationFixture(proxied, seat);
    await svc.reconcileActiveContinuations();
    expect(errors).toEqual([]);
    expect(stats().interloperAttempted).toBe(true);
    expect(stats().interloperBlockedByWriteLock).toBe(true);
  });
});
