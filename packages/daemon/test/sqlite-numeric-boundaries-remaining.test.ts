// workspaces-emqy9: real in-memory SQLite RED/GREEN boundary pins for every remaining numeric adapter site from the 101-column census.
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSeatQuestionStore } from "../src/adapters/seat-question-store.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { sqliteExternalInstallJournal } from "../src/adapters/sqlite-external-install-journal.js";
import { SqliteLaunchedPersona } from "../src/adapters/sqlite-launched-persona.js";
import { SqlitePersonaLaunchWriter } from "../src/adapters/sqlite-persona-launch-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { SqliteSeatCredentialStore } from "../src/adapters/sqlite-seat-credentials.js";
import { safeSqliteInteger } from "../src/adapters/sqlite-safe-integer.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatQuestionService } from "../src/domain/seat-question-policy.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { seatId } from "../src/domain/seat/seat.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import { SeatCredential } from "../src/domain/seat-identity/seat-credential.js";

const BAD_STORED_INTS: unknown[] = [Buffer.from([1]), "bad", 1.5, 9007199254740993n];
const BAD_WRITE_INTS: number[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1];

function migratedDb() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  return db;
}

describe("emqy9 remaining SQLite numeric boundaries", () => {
  it("sqlite-native-endpoints refuses non-safe-integer claude_pid writes and preserves null/safe writes", () => {
    const db = migratedDb();
    try {
      const endpoints = new SqliteNativeEndpoints(db);
      const id = nodeId("01ARZ3NDEKTSV4RRFFQ69G5FAV");
      const base = {
        nodeId: id,
        sessionName: sessionName("dev-a@rig"),
        generation: "g1",
        socketPath: "/tmp/a.sock",
        transcriptPath: "/tmp/a.jsonl",
        claudePid: 4321,
        execPath: "/usr/bin/claude",
        claudeVersion: "2.1.1",
        probeResult: "pass",
        nameEnvelope: true,
        registeredAtText: timeTextOf("2026-12-15T00:00:00.000Z"),
      };
      endpoints.upsert(base);
      expect(endpoints.get(id)?.claudePid).toBe(4321);
      endpoints.upsert({ ...base, claudePid: null });
      expect(endpoints.get(id)?.claudePid).toBeNull();
      for (const bad of BAD_WRITE_INTS) {
        expect(() => { endpoints.upsert({ ...base, claudePid: bad }); }).toThrow("stored_numeric_unavailable");
        expect(() => { endpoints.repairProbe({
          nodeId: id,
          claudePid: bad,
          execPath: "/usr/bin/claude",
          version: "2.1.1",
          nameEnvelope: true,
          was: "fail:probe_error",
        }); }).toThrow("stored_numeric_unavailable");
      }
    } finally { db.close(); }
  });

  it("sqlite-discovery-repository refuses malformed stored pid on read and unsafe pid on write", () => {
    const db = migratedDb();
    try {
      const repo = new SqliteDiscoveryRepository(db);
      const created = repo.upsertDiscoveredSession({
        tmuxSession: sessionName("disc-1"),
        tmuxPane: "%1",
        pid: 1234,
        runtimeHint: "claude-code",
        confidence: "high",
      });
      expect(created.pid).toBe(1234);
      const withNull = repo.upsertDiscoveredSession({
        tmuxSession: sessionName("disc-1"),
        tmuxPane: "%1",
        runtimeHint: "claude-code",
        confidence: "high",
      });
      expect(withNull.pid).toBeNull();

      for (const bad of BAD_WRITE_INTS) {
        expect(() => repo.upsertDiscoveredSession({
          tmuxSession: sessionName("disc-1"),
          tmuxPane: "%1",
          pid: bad,
          runtimeHint: "claude-code",
          confidence: "high",
        })).toThrow("stored_numeric_unavailable");
        expect(() => repo.upsertDiscoveredSession({
          tmuxSession: sessionName("disc-2"),
          tmuxPane: "%2",
          pid: bad,
          runtimeHint: "claude-code",
          confidence: "high",
        })).toThrow("stored_numeric_unavailable");
      }

      for (const bad of BAD_STORED_INTS) {
        db.prepare("UPDATE discovered_sessions SET pid = ? WHERE id = ?").run(bad, created.id);
        expect(() => repo.getDiscoveredSession(created.id)).toThrow("stored_numeric_unavailable");
        expect(() => repo.listDiscovered()).toThrow("stored_numeric_unavailable");
        expect(() => repo.getByTmuxIdentity("disc-1", "%1")).toThrow("stored_numeric_unavailable");
      }
    } finally { db.close(); }
  });

  it("sqlite-seat-reader and sqlite-seat-writer refuse malformed observed_pid and matched_layer", () => {
    const db = migratedDb();
    try {
      const records = new SqliteRigRepositoryRecords(db);
      const rigs = new RigRepository(records);
      const rig = rigs.createRig("rig-verdict");
      const node = rigs.addNode(rig.id, logicalId("dev.a"), { role: "worker", runtime: "claude-code" });
      const reader = new SqliteSeatReader(db);
      const writer = new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db)));
      const sid = seatId(rig.id, logicalId("dev.a"));
      const validIdentity = {
        verdict: "verified" as const,
        evidenceSource: null,
        reason: null,
        evidence: { registeredPane: "%1", observedPid: 555, observedCommand: "claude", matchedLayer: 2 },
        sessionName: "dev-a@rig-verdict",
        observedAt: timeTextOf("2026-12-15T00:00:00.000Z"),
      };
      expect(writer.recordIdentityVerdict(sid, validIdentity)).toEqual({ kind: "done" });
      expect(reader.identityForNode(node.id)?.evidence).toMatchObject({ observedPid: 555, matchedLayer: 2 });
      expect(reader.identityOfRig(rig.id).get(logicalId("dev.a"))?.evidence).toMatchObject({ observedPid: 555, matchedLayer: 2 });

      for (const bad of BAD_WRITE_INTS) {
        expect(() => writer.recordIdentityVerdict(sid, {
          ...validIdentity,
          evidence: { ...validIdentity.evidence, observedPid: bad },
        })).toThrow("stored_numeric_unavailable");
        expect(() => writer.recordIdentityVerdict(sid, {
          ...validIdentity,
          evidence: { ...validIdentity.evidence, matchedLayer: bad },
        })).toThrow("stored_numeric_unavailable");
      }

      for (const bad of BAD_STORED_INTS) {
        db.prepare("UPDATE seat_identity_verdicts SET observed_pid = ?, matched_layer = 2 WHERE node_id = ?").run(bad, node.id);
        expect(() => reader.identityForNode(node.id)).toThrow("stored_numeric_unavailable");
        expect(() => reader.identityOfRig(rig.id)).toThrow("stored_numeric_unavailable");
        expect(() => reader.identityOfAllRigs()).toThrow("stored_numeric_unavailable");
        db.prepare("UPDATE seat_identity_verdicts SET observed_pid = 555, matched_layer = ? WHERE node_id = ?").run(bad, node.id);
        expect(() => reader.identityForNode(node.id)).toThrow("stored_numeric_unavailable");
        expect(() => reader.identityOfRig(rig.id)).toThrow("stored_numeric_unavailable");
      }
    } finally { db.close(); }
  });

  it("rigs.question_auto_answer_minutes fails closed (never auto-answers) on malformed stored values and refuses unsafe writes", async () => {
    const db = migratedDb();
    try {
      const records = new SqliteRigRepositoryRecords(db);
      const rigs = new RigRepository(records);
      const rig = rigs.createRig("rig-q");
      const node = rigs.addNode(rig.id, logicalId("exec.cos"), { role: "coordinator", runtime: "claude-code" });
      const qStore = new SqliteSeatQuestionStore(db);

      records.setRigQuestionAutoAnswerMinutes(rig.id, 15);
      expect(records.getRigQuestionAutoAnswerMinutes(rig.id)).toBe(15);
      expect(qStore.rigWaitMinutes(rig.id)).toBe(15);
      records.setRigQuestionAutoAnswerMinutes(rig.id, null);
      expect(records.getRigQuestionAutoAnswerMinutes(rig.id)).toBeNull();
      expect(qStore.rigWaitMinutes(rig.id)).toBeNull();

      for (const bad of BAD_WRITE_INTS) {
        expect(() => { records.setRigQuestionAutoAnswerMinutes(rig.id, bad); }).toThrow("stored_numeric_unavailable");
      }

      const nowMs = Date.parse("2026-12-15T10:00:00.000Z");
      const toolInput = {
        questions: [{
          question: "Ship?",
          options: [{ label: "Yes (Recommended)" }, { label: "No" }],
        }],
      };

      for (const bad of BAD_STORED_INTS) {
        db.prepare("UPDATE rigs SET question_auto_answer_minutes = ? WHERE id = ?").run(bad, rig.id);
        expect(() => records.getRigQuestionAutoAnswerMinutes(rig.id)).toThrow("stored_numeric_unavailable");
        expect(qStore.rigWaitMinutes(rig.id)).toEqual({ unavailable: "stored_numeric_unavailable" });

        const emitted: unknown[] = [];
        const service = new SeatQuestionService({
          store: qStore,
          resolveSeat: () => ({ rigId: rig.id, nodeId: node.id, sessionName: sessionName("exec-cos@rig-q"), runtime: "claude-code" }),
          stillAsking: () => true,
          recordAsking: () => undefined,
          emit: (event) => { emitted.push(event); },
          tell: () => Promise.resolve(),
          howToOverride: () => "reply",
          clock: { now: () => instantOf(new Date(nowMs)) },
          monotonicClock: { nowMs: () => nowMs },
          sleep: () => Promise.resolve(),
        });
        const reply = await service.wait({
          requestId: `req-${String(bad)}`,
          sessionName: sessionName("exec-cos@rig-q"),
          nodeId: node.id,
          generation: "g1",
          askedAtMs: nowMs,
          toolInput,
        });
        expect(reply).toEqual({ action: "none", why: "stored_numeric_unavailable" });
      }

      // Also verify take() fails closed when question_auto_answer_minutes becomes corrupt while waiting
      records.setRigQuestionAutoAnswerMinutes(rig.id, 1);
      const dueNow = nowMs + 120_000;
      const emittedTake: unknown[] = [];
      const rowId = SeatQuestionService.rowId(node.id, "req-take-corrupt");
      qStore.insert({
        id: rowId,
        rigId: rig.id,
        nodeId: node.id,
        sessionName: sessionName("exec-cos@rig-q"),
        generation: "g1",
        state: "waiting",
        toolInput,
        askedAt: instantOf(new Date(nowMs)),
        dueAt: instantOf(new Date(nowMs + 60_000)),
        note: null,
      });
      db.prepare("UPDATE rigs SET question_auto_answer_minutes = ? WHERE id = ?").run(Buffer.from([1]), rig.id);
      const serviceTake = new SeatQuestionService({
        store: qStore,
        resolveSeat: () => ({ rigId: rig.id, nodeId: node.id, sessionName: sessionName("exec-cos@rig-q"), runtime: "claude-code" }),
        stillAsking: () => true,
        recordAsking: () => undefined,
        emit: (event) => { emittedTake.push(event); },
        tell: () => Promise.resolve(),
        howToOverride: () => "reply",
        clock: { now: () => instantOf(new Date(dueNow)) },
        monotonicClock: { nowMs: () => dueNow },
        sleep: () => Promise.resolve(),
      });
      const takeReply = await serviceTake.wait({
        requestId: "req-take-corrupt",
        sessionName: sessionName("exec-cos@rig-q"),
        nodeId: node.id,
        generation: "g1",
        askedAtMs: nowMs,
        toolInput,
      });
      expect(takeReply).toEqual({ action: "none", why: "stored_numeric_unavailable" });
      expect(qStore.get(rowId)?.state).toBe("held");
      expect(emittedTake.length).toBeGreaterThan(0);
    } finally { db.close(); }
  });

  it("sqlite-bootstrap-records and sqlite-external-install-journal guard seq and settled_event_seq", () => {
    const db = migratedDb();
    try {
      const boot = new SqliteBootstrapRecords(db);
      const ext = sqliteExternalInstallJournal(db);
      boot.insertRun("run-1", "cli", "ref-1");
      boot.insertAction("act-1", "run-1", 1, "runtime_check", null, null, "completed");
      expect(boot.findAction("act-1")?.seq).toBe(1);
      expect(boot.listRunActions("run-1")[0]?.seq).toBe(1);

      for (const bad of BAD_WRITE_INTS) {
        expect(() => { boot.insertAction("act-bad", "run-1", bad, "runtime_check", null, null, "completed"); }).toThrow("stored_numeric_unavailable");
        expect(() => { ext.record({
          id: "ext-bad",
          bootstrapId: "run-1",
          seq: bad,
          actionKind: "install",
          requirementName: "tool",
          provider: "brew",
          commandPreview: "brew install x",
          status: "ok",
          detail: { stdout: null, errorMessage: null, durationMs: 1 },
        }); }).toThrow("stored_numeric_unavailable");
      }

      for (const bad of BAD_STORED_INTS) {
        db.prepare("UPDATE bootstrap_actions SET seq = ? WHERE id = 'act-1'").run(bad);
        expect(() => boot.findAction("act-1")).toThrow("stored_numeric_unavailable");
        expect(() => boot.listRunActions("run-1")).toThrow("stored_numeric_unavailable");
      }

      for (const bad of BAD_STORED_INTS) {
        db.prepare("UPDATE bootstrap_runs SET settled_event_seq = ? WHERE id = 'run-1'").run(bad);
        expect(() => boot.settleRun("run-1", {
          status: "failed",
          rigId: null,
          applied: false,
          event: { type: "bootstrap.failed", runId: "run-1", sourceRef: "ref-1", error: "test" },
        })).toThrow("stored_numeric_unavailable");
      }
    } finally { db.close(); }
  });

  it("sqlite-launched-persona fails closed to unknown on malformed covered_started_seq or events.seq and beginOccupant refuses unsafe event seq", () => {
    const db = migratedDb();
    try {
      const records = new SqliteRigRepositoryRecords(db);
      const rigs = new RigRepository(records);
      const rig = rigs.createRig("rig-persona");
      const node = rigs.addNode(rig.id, logicalId("dev.a"), { role: "worker", runtime: "claude-code" });
      const sessions = new SqliteSessionRecords(db);
      const tenure = sessions.mintTenure(node.id, "fresh", { reservedGeneration: "gen-1" });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES ('s1', ?, 'dev-a@rig-persona', 'running', 'ready')").run(node.id);
      db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES ('b1', ?, 'dev-a@rig-persona', 'tmux')").run(node.id);
      const writer = new SqlitePersonaLaunchWriter(db, () => "nonce-1");
      const nonce = writer.beginOccupant(node.id, "s1");
      writer.recordDelivered(node.id, nonce, {
        occupantGeneration: tenure.generationUuid,
        roleRealpath: "/role.md",
        releaseId: "2026-12-15-aaaa1111",
        relativePath: "agents/engineer.md",
        digest: "a".repeat(64),
      });
      const reader = new SqliteLaunchedPersona(db, sessions);
      expect(reader.launchedPersonaOf(node.id).kind).toBe("known");

      // Add a restart_in_place_started event (seq > 0) AND corrupt covered_started_seq to non-numeric TEXT/BLOB so JS `started > covered` would be false!
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'seat.restart_in_place_started', '{}')").run(rig.id, node.id);
      for (const bad of BAD_STORED_INTS) {
        db.prepare("UPDATE bindings SET covered_started_seq = ? WHERE node_id = ?").run(bad, node.id);
        expect(reader.launchedPersonaOf(node.id)).toEqual({ kind: "unknown", reason: "stored_numeric_unavailable" });
      }

      // Restore valid covered_started_seq, then insert an unsafe events.seq
      db.prepare("UPDATE bindings SET covered_started_seq = 1 WHERE node_id = ?").run(node.id);
      db.prepare("INSERT INTO events (seq, rig_id, node_id, type, payload) VALUES (?, ?, ?, 'seat.restart_in_place_started', '{}')").run(9007199254740993n, rig.id, node.id);
      expect(reader.launchedPersonaOf(node.id)).toEqual({ kind: "unknown", reason: "stored_numeric_unavailable" });
      expect(() => writer.beginOccupant(node.id, "s1")).toThrow("stored_numeric_unavailable");
    } finally { db.close(); }
  });

  it("sqlite-queued-messages and sqlite-outbox-entries guard attempts, lane, recordHopPause, and releaseClaim", () => {
    const db = migratedDb();
    try {
      const outbox = new OutboxHandler(db);
      const store = new MessageStore(db);
      const queued = new SqliteQueuedMessages(db);
      const id = messageId("msg-num-1");
      store.accept({ id, seat: "dev@rig", sender: "cos@rig", body: "hi", messageClass: "content", lane: 2 }, { kind: "noLocalNode" });

      for (const bad of BAD_STORED_INTS) {
        db.prepare("UPDATE outbox_entries SET attempts = ?, lane = 2 WHERE outbox_id = ?").run(bad, id);
        expect(() => queued.openRowsFor("dev@rig", 10)).toThrow("stored_numeric_unavailable");
        expect(() => outbox.getById(id)).toThrow("stored_numeric_unavailable");
        expect(() => { store.recordHopPause(id, "busy", Date.now() + 60_000); }).toThrow("stored_numeric_unavailable");
        expect(() => { store.releaseClaim(id); }).toThrow("stored_numeric_unavailable");

        db.prepare("UPDATE outbox_entries SET attempts = 1, lane = ? WHERE outbox_id = ?").run(bad, id);
        expect(() => queued.openRowsFor("dev@rig", 10)).toThrow("stored_numeric_unavailable");
        expect(() => outbox.getById(id)).toThrow("stored_numeric_unavailable");
      }
    } finally { db.close(); }
  });

  it("sqlite-replacement-returns guards stored seal and MAX_SAFE_INTEGER seal overflow", () => {
    const db = migratedDb();
    try {
      const returns = new SqliteReplacementReturns(db);
      const key = JSON.stringify(["node", "n1"]);
      db.prepare("INSERT INTO replacement_returns (cohort_key, sender, seal, state) VALUES (?, 'cos@rig', ?, 'open')").run(key, 9007199254740993n);
      expect(() => { returns.sweep(() => "created"); }).toThrow("stored_numeric_unavailable");

      db.prepare("UPDATE replacement_returns SET seal = ?, state = 'sealed' WHERE cohort_key = ?").run(Number.MAX_SAFE_INTEGER, key);
      expect(() => { returns.settle(
        { id: messageId("m1"), sender: "cos@rig", target: { kind: "node", nodeId: nodeId("n1") }, seat: "dev@rig", generation: null, verdict: "absent" },
        () => true,
        () => "created",
      ); }).toThrow("stored_numeric_unavailable");

      db.prepare("DELETE FROM replacement_returns").run();
      for (const bad of [Buffer.from([1]), "bad", 1.5]) {
        db.prepare("INSERT INTO replacement_returns (cohort_key, sender, seal, state) VALUES (?, 'cos@rig', ?, 'open')").run(key, bad);
        expect(() => { returns.sweep(() => "created"); }).toThrow("stored_numeric_unavailable");
        db.prepare("DELETE FROM replacement_returns").run();
      }

      // Corrupt sealed row hidden below a higher integer seal (MAX(seal) = 2 would mask 1.5 without preflight)
      db.prepare("INSERT INTO replacement_returns (cohort_key, sender, seal, state) VALUES (?, 'cos@rig', 1.5, 'sealed')").run(key);
      db.prepare("INSERT INTO replacement_returns (cohort_key, sender, seal, state) VALUES (?, 'cos@rig', 2, 'sealed')").run(key);
      expect(() => { returns.settle(
        { id: messageId("m2"), sender: "cos@rig", target: { kind: "node", nodeId: nodeId("n1") }, seat: "dev@rig", generation: null, verdict: "absent" },
        () => true,
        () => "created",
      ); }).toThrow("stored_numeric_unavailable");
    } finally { db.close(); }
  });

  it("safeSqliteInteger enforces exact safe integer bounds on bigint inputs", () => {
    expect(safeSqliteInteger(BigInt(Number.MAX_SAFE_INTEGER), "test.id")).toBe(Number.MAX_SAFE_INTEGER);
    expect(safeSqliteInteger(BigInt(Number.MIN_SAFE_INTEGER), "test.id")).toBe(Number.MIN_SAFE_INTEGER);
    expect(() => safeSqliteInteger(BigInt(Number.MAX_SAFE_INTEGER) + 1n, "test.id")).toThrow("stored_numeric_unavailable");
    expect(() => safeSqliteInteger(BigInt(Number.MIN_SAFE_INTEGER) - 1n, "test.id")).toThrow("stored_numeric_unavailable");
  });

  it("sqlite-edg-graph-store refuses unsafe numeric writes on executions and certificates", () => {
    const db = migratedDb();
    try {
      const edg = new SqliteEdgGraphStore(db);
      const now = timeTextOf("2026-12-15T00:00:00.000Z");
      edg.insertGraph({
        graphId: "g1",
        graphHash: "h1",
        scope: { kind: "in_seat" },
        rigId: null,
        ownerSession: "dev@rig",
        workflowInstanceId: null,
        rootQitemId: null,
        specJson: "{}",
        status: { kind: "active" },
        createdAt: now,
        updatedAt: now,
      });
      const validExec = {
        executionId: "e1",
        graphId: "g1",
        nodeId: "n1",
        attempt: 1,
        status: { kind: "ok" as const },
        exitCode: 0,
        stdoutTail: null,
        stderrTail: null,
        spillPath: null,
        receiptHash: "r1",
        startedAt: now,
        finishedAt: now,
      };
      edg.insertExecution(validExec);
      expect(edg.getExecution("e1")?.attempt).toBe(1);

      for (const bad of BAD_WRITE_INTS) {
        expect(() => { edg.insertExecution({ ...validExec, executionId: "e-bad-a", attempt: bad }); }).toThrow("stored_numeric_unavailable");
        expect(() => edg.insertExecutionIfAbsent({ ...validExec, executionId: "e-bad-b", exitCode: bad })).toThrow("stored_numeric_unavailable");
        expect(() => edg.updateExecution({ ...validExec, exitCode: bad })).toThrow("stored_numeric_unavailable");
        expect(() => { edg.insertCertificate({
          certId: "c-bad",
          graphId: "g1",
          graphHash: "h1",
          nodeId: "n1",
          predReceiptHashesJson: "[]",
          exactArgsHash: "ah",
          receiptHash: "rh",
          bypassedBoundary: { kind: "in_seat_turn" },
          selectorKind: { kind: "deterministic" },
          selectorTokens: { kind: "measured", value: bad },
          createdAt: now,
        }); }).toThrow("stored_numeric_unavailable");
      }
    } finally { db.close(); }
  });

  it("sqlite-seat-credentials pruneExpiredRevocations refuses unsafe/malformed id without deleting any row", () => {
    const db = migratedDb();
    try {
      const records = new SqliteRigRepositoryRecords(db);
      const rigs = new RigRepository(records);
      const rig = rigs.createRig("rig-cred");
      const seat = rigs.addNode(rig.id, logicalId("dev.a"), { role: "worker", runtime: "claude-code" }).id;
      const store = new SqliteSeatCredentialStore(db);
      const cred = SeatCredential.fromRandom("x".repeat(43));
      const oldIso = "2020-01-01T00:00:00.000Z";
      const safeId = store.record({ seat, generation: "g1", kind: "launch", credential: cred });
      db.prepare("UPDATE seat_credentials SET revoked_at = ?, revoke_reason = 'respawn' WHERE id = ?").run(oldIso, safeId);
      db.prepare("INSERT INTO seat_credentials (id, node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES (?, ?, 'g1', 'd-unsafe', 'fresh', ?, 'respawn')")
        .run(9007199254740993n, seat, oldIso);
      expect(() => store.pruneExpiredRevocations(Date.parse("2026-12-15T00:00:00.000Z"))).toThrow("stored_numeric_unavailable");
      const count = (db.prepare("SELECT COUNT(*) AS c FROM seat_credentials").get() as { c: number }).c;
      expect(count).toBe(2);
    } finally { db.close(); }
  });
});
