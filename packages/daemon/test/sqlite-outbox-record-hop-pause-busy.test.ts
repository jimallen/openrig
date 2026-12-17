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
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { messageId, type GateLookup, type LastHop, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import { MessageObligations } from "../src/domain/seat-messaging/pump-ports.js";
import { watchdogWakeObligation } from "../src/domain/watchdog-delivery-status.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { parseInstant } from "../src/domain/time-values.js";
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

    const jobs = new SqliteWatchdogJobs(c1);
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
      clock: () => now,
      timing: { tickMs: 40, pauseRecheckMs: 80, backoffMs: [60_000] },
      log: (line) => { logged.push(line); },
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
});
