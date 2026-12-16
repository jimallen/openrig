// workspaces-6oe5x (43k2 G22): adapter-held business policies moved into domain authorities.
// Pins F515 (seat-credential revocation retention & non-exposure guard + SeatCredentials port/service),
// F516 (outbox ackNative & retiring-occupant handover domain deciders),
// F517 (queue wake consumption & wait-reminder disposition domain deciders),
// F518 (hc delivery outcome evidence classifier, turn/restart predicates, refusal classifier, blocked-dialog policy).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDaemon } from "../src/startup.js";
import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { OutboxHandlerError } from "../src/domain/outbox-handler.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import {
  REVOCATION_RETENTION_MS,
  decideExpiredRevocationPrunes,
} from "../src/domain/seat-identity/seat-credential-revocation.js";
import {
  SqliteSeatCredentialStore,
  cryptoSeatCredentialSource,
} from "../src/adapters/sqlite-seat-credentials.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { decideNativeAck } from "../src/domain/native-custody.js";
import {
  filterTakenSince,
  isHandOverEligibleClass,
  planRetiringOccupantHandOver,
} from "../src/domain/seat-messaging/retiring-occupant-handover.js";
import {
  classifyWaitReminderDisposition,
  isAttachedWatchdogLive,
  isFailedWakeDelivery,
  isWakeBindingActiveForAttempt,
  matchesWaitReminderPark,
  projectParkWakeStatus,
  selectBlockedQitemsForWatchdog,
  selectLiveAttachedWatchdogs,
  wakeAttemptConsumesAttachedWatchdog,
  wakeAttemptConsumesOneShot,
} from "../src/domain/queue/queue-wake-repository.js";
import {
  CORE_RESTART_MARGIN_MS,
  classifyEvidence,
  coreRestartedAfterSend,
  defaultBlockedPolicy,
  definiteRefusal,
  noTurnSince,
  turnAdvanced,
  type HcEvidence,
  type HcPendingSend,
} from "../src/domain/terminal/hc-delivery-outcome.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe("workspaces-6oe5x F515: seat-credential revocation retention & non-exposure guard in domain", () => {
  const NOW_MS = Date.parse("2026-12-15T00:00:00.000Z");
  const EXPIRED_AT = "2026-11-10T00:00:00.000Z"; // 35 days old
  const EXACT_BOUNDARY_AT = new Date(NOW_MS - REVOCATION_RETENTION_MS).toISOString(); // exactly 30 days
  const RECENT_AT = "2026-12-01T00:00:00.000Z"; // 14 days old
  const SEAT_A = mintNodeId("node-a");

  it("F1 (verify-sec, domain): prunes only closed-set known revocation reasons and retains unknown/empty/malformed reasons", () => {
    expect(
      decideExpiredRevocationPrunes(
        [
          { id: 101, seat: SEAT_A, generation: "g-known", revokedAt: EXPIRED_AT, reason: "archived" },
          { id: 102, seat: SEAT_A, generation: "g-known", revokedAt: EXPIRED_AT, reason: "operator" },
          { id: 103, seat: SEAT_A, generation: "g-known", revokedAt: EXPIRED_AT, reason: "respawn" },
          { id: 104, seat: SEAT_A, generation: "g-unk", revokedAt: EXPIRED_AT, reason: "unknown_reason" },
          { id: 105, seat: SEAT_A, generation: "g-unk", revokedAt: EXPIRED_AT, reason: "" },
          { id: 106, seat: SEAT_A, generation: "g-unk", revokedAt: EXPIRED_AT, reason: "operator " },
          { id: 107, seat: SEAT_A, generation: "g-unk", revokedAt: EXPIRED_AT, reason: "Operator" },
        ],
        NOW_MS,
      ),
    ).toEqual([101, 102, 103]);
  });

  it("F1 (verify-sec, real SQLite): SqliteSeatCredentialStore retains unknown/empty revocation reasons and prunes known expired rows", () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES ('r-f1', 'r-f1', datetime('now'), datetime('now'))").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at) VALUES ('n-f1', 'r-f1', 'dev', 'claude-code', datetime('now'))").run();
    db.prepare(
      "INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n-f1', 'g-unk', 'digest-unk', 'launch', ?, 'unknown_reason')",
    ).run(EXPIRED_AT);
    db.prepare(
      "INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n-f1', 'g-empty', 'digest-empty', 'launch', ?, '')",
    ).run(EXPIRED_AT);
    db.prepare(
      "INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n-f1', 'g-ok', 'digest-ok', 'launch', ?, 'operator')",
    ).run(EXPIRED_AT);

    const store = new SqliteSeatCredentialStore(db);
    expect(store.pruneExpiredRevocations(NOW_MS)).toBe(1);
    const remaining = db
      .prepare("SELECT digest, revoke_reason AS reason FROM seat_credentials WHERE node_id = 'n-f1' ORDER BY id")
      .all() as { digest: string; reason: string }[];
    expect(remaining).toEqual([
      { digest: "digest-unk", reason: "unknown_reason" },
      { digest: "digest-empty", reason: "" },
    ]);
  });

  it("prunes strictly older than 30 days, preserves boundary/recent/live/malformed, and blocks exposure of older live or respawn-restorable rows", () => {
    expect(REVOCATION_RETENTION_MS).toBe(30 * 24 * 60 * 60 * 1000);
    // Prunes strictly past 30d with valid reason, keeps exact 30d boundary, keeps recent, keeps malformed missing reason, keeps unparseable time
    expect(
      decideExpiredRevocationPrunes(
        [
          { id: 1, seat: SEAT_A, generation: "g1", revokedAt: EXPIRED_AT, reason: "operator" },
          { id: 2, seat: SEAT_A, generation: "g1", revokedAt: EXACT_BOUNDARY_AT, reason: "operator" },
          { id: 3, seat: SEAT_A, generation: "g1", revokedAt: RECENT_AT, reason: "operator" },
          { id: 4, seat: SEAT_A, generation: "g1", revokedAt: EXPIRED_AT, reason: null },
          { id: 5, seat: SEAT_A, generation: "g1", revokedAt: "not-a-timestamp", reason: "operator" },
          { id: 6, seat: SEAT_A, generation: "g1", revokedAt: null, reason: null },
        ],
        NOW_MS,
      ),
    ).toEqual([1]);

    // Older live row blocks pruning ALL newer expired revocations in the same (seat, generation) (no cascading exposure)
    expect(
      decideExpiredRevocationPrunes(
        [
          { id: 10, seat: SEAT_A, generation: "g-live", revokedAt: null, reason: null },
          { id: 11, seat: SEAT_A, generation: "g-live", revokedAt: EXPIRED_AT, reason: "operator" },
          { id: 12, seat: SEAT_A, generation: "g-live", revokedAt: EXPIRED_AT, reason: "archived" },
          // Different generation is independent and still pruned
          { id: 13, seat: SEAT_A, generation: "g-other", revokedAt: EXPIRED_AT, reason: "operator" },
        ],
        NOW_MS,
      ),
    ).toEqual([13]);

    // Older respawn-revoked row (restorable by give-back) ALSO blocks pruning newer expired revocations
    expect(
      decideExpiredRevocationPrunes(
        [
          { id: 20, seat: SEAT_A, generation: "g-respawn", revokedAt: RECENT_AT, reason: "respawn" },
          { id: 21, seat: SEAT_A, generation: "g-respawn", revokedAt: EXPIRED_AT, reason: "operator" },
        ],
        NOW_MS,
      ),
    ).toEqual([]);

    // Older malformed row (revokedAt: null, reason: "operator") is NOT live under Clause 1 and NOT respawn-restorable, so expired newer row CAN be pruned
    expect(
      decideExpiredRevocationPrunes(
        [
          { id: 30, seat: SEAT_A, generation: "g-malformed-older", revokedAt: null, reason: "operator" },
          { id: 31, seat: SEAT_A, generation: "g-malformed-older", revokedAt: EXPIRED_AT, reason: "operator" },
        ],
        NOW_MS,
      ),
    ).toEqual([31]);

    // Fail-closed on invalid clock or negative retention
    expect(decideExpiredRevocationPrunes([{ id: 1, seat: SEAT_A, generation: "g1", revokedAt: EXPIRED_AT, reason: "operator" }], Number.NaN)).toEqual([]);
    expect(decideExpiredRevocationPrunes([{ id: 1, seat: SEAT_A, generation: "g1", revokedAt: EXPIRED_AT, reason: "operator" }], NOW_MS, -1)).toEqual([]);
  });

  it("SqliteSeatCredentialStore and SeatCredentials.pruneExpiredRevocations enforce Clause 1 & respawn non-exposure over real SQLite", () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES ('r1', 'r1', datetime('now'), datetime('now'))").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at) VALUES ('n1', 'r1', 'dev', 'claude-code', datetime('now'))").run();
    const store = new SqliteSeatCredentialStore(db);
    const svc = new SeatCredentials({ store, source: cryptoSeatCredentialSource, records: new SqliteSessionRecords(db), enforcementEnabled: false });

    // (a) Malformed candidate: revoked_at 40 days ago, revoke_reason NULL -> fail-closed, NOT deleted
    db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-mal', 'd1', 'fresh', datetime('now', '-40 days'), NULL)").run();
    // (b) Older respawn-revoked row + newer expired revocation -> newer NOT deleted (prevents give-back exposure)
    db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-resp', 'd2', 'fresh', datetime('now', '-5 days'), 'respawn')").run();
    db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-resp', 'd3', 'fresh', datetime('now', '-40 days'), 'operator')").run();
    // (c) Older malformed (revoked_at NULL, reason 'operator') + newer expired -> newer IS deleted (aligned with Clause 1)
    db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-c1', 'd4', 'fresh', NULL, 'operator')").run();
    db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-c1', 'd5', 'fresh', datetime('now', '-40 days'), 'operator')").run();

    const pruned = svc.pruneExpiredRevocations();
    expect(pruned).toBe(1);
    const remaining = (db.prepare("SELECT digest FROM seat_credentials ORDER BY id").all() as { digest: string }[]).map((r) => r.digest);
    expect(remaining).toEqual(["d1", "d2", "d3", "d4"]);
  });

  it("createDaemon prunes expired revocations at startup through SeatCredentials (closing HEX-004)", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "g22-startup-prune-"));
    const dbPath = path.join(scratch, "daemon.sqlite");
    const savedEnv: Map<string, string | undefined> = new Map();
    for (const k of ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"]) {
      savedEnv.set(k, process.env[k]);
    }
    try {
      const seedDb = createDb(dbPath);
      try {
        migrate(seedDb, ALL_MIGRATIONS);
        seedDb.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES ('r1', 'r1', datetime('now'), datetime('now'))").run();
        seedDb.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at) VALUES ('n1', 'r1', 'dev', 'claude-code', datetime('now'))").run();
        seedDb.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-exp', 'd-exp', 'fresh', datetime('now', '-40 days'), 'operator')").run();
        seedDb.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-keep', 'd-live', 'fresh', NULL, NULL)").run();
        seedDb.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES ('n1', 'g-keep', 'd-protected', 'fresh', datetime('now', '-40 days'), 'operator')").run();
      } finally {
        seedDb.close();
      }

      process.env["OPENRIG_HOME"] = path.join(scratch, "home");
      process.env["OPENRIG_DB"] = dbPath;
      delete process.env["OPENRIG_URL"];
      delete process.env["OPENRIG_PORT"];
      process.env["OPENRIG_NO_KERNEL"] = "1";
      const daemon = await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath });
      try {
        const remaining = (daemon.db.prepare("SELECT digest FROM seat_credentials ORDER BY id").all() as { digest: string }[]).map((r) => r.digest);
        expect(remaining).toEqual(["d-live", "d-protected"]);
      } finally {
        daemon.db.close();
      }

      // HEX-004 pin: startup.ts routes pruning through the SeatCredentials domain service, never the raw SQLite store.
      const startupSrc = fs.readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
      expect(startupSrc).toContain("seatCredentials.pruneExpiredRevocations()");
      expect(startupSrc).not.toContain("seatCredentialStore.pruneExpiredRevocations()");
    } finally {
      restoreDaemonFixtureEnvironment(savedEnv);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("workspaces-6oe5x F516: outbox ackNative and retiring-occupant handover domain deciders", () => {
  it("decideNativeAck owns every native ack matching, duplicate-blocking, and late-ack transition", () => {
    const base = {
      state: "sending",
      path: "native",
      evidence: "native_written",
      detail: null,
      nonce: "n1",
      destinationSession: "dev@rig",
      ackPromptId: null,
      pumpOwned: false,
    };
    const input = { nonce: "n1", destinationSession: "dev@rig", promptId: "p1" };

    expect(decideNativeAck(undefined, input)).toEqual({ kind: "no_match" });
    expect(decideNativeAck({ ...base, nonce: "wrong" }, input)).toEqual({ kind: "no_match" });
    expect(decideNativeAck({ ...base, destinationSession: "other@rig" }, input)).toEqual({ kind: "no_match" });
    expect(decideNativeAck({ ...base, pumpOwned: true }, input)).toEqual({ kind: "no_match" });
    expect(decideNativeAck(base, input)).toEqual({ kind: "settle", fromState: "sending", detail: null });
    expect(decideNativeAck({ ...base, state: "delivered", ackPromptId: "p1" }, input)).toEqual({ kind: "acked" });
    expect(decideNativeAck({ ...base, state: "delivered", ackPromptId: "p0" }, input)).toEqual({ kind: "already_delivered" });
    expect(decideNativeAck({ ...base, state: "delivered", ackPromptId: null }, { ...input, promptId: null })).toEqual({ kind: "already_delivered" });
    expect(decideNativeAck({ ...base, state: "indeterminate", evidence: "native_unconfirmed", detail: "timeout" }, input)).toEqual({
      kind: "settle",
      fromState: "indeterminate",
      detail: "late, after indeterminate (timeout)",
    });
    expect(decideNativeAck({ ...base, state: "indeterminate", evidence: "tmux_pasted" }, input)).toEqual({ kind: "already_delivered" });
    expect(decideNativeAck({ ...base, state: "failed", evidence: "native_unconfirmed" }, input)).toEqual({ kind: "already_delivered" });
    expect(decideNativeAck({ ...base, state: "failed", evidence: "tmux_error" }, input)).toEqual({
      kind: "settle",
      fromState: "failed",
      detail: "late, after a fallback that did not land",
    });
    expect(decideNativeAck({ ...base, state: "retained", evidence: "typing_guard" }, input)).toEqual({
      kind: "settle",
      fromState: "retained",
      detail: "late, after a fallback that did not land",
    });
    expect(decideNativeAck({ ...base, state: "retired" }, input)).toEqual({ kind: "no_match" });
  });

  it("planRetiringOccupantHandOver and filterTakenSince own class eligibility, cutoff validation, carry synthesis, idempotency, and open reissue selection", () => {
    expect(isHandOverEligibleClass(null)).toBe(true);
    expect(isHandOverEligibleClass("content")).toBe(true);
    expect(isHandOverEligibleClass("nudge")).toBe(true);
    expect(isHandOverEligibleClass("lifecycle")).toBe(false);
    expect(isHandOverEligibleClass("command")).toBe(false);

    expect(() => filterTakenSince([], "not-a-time" as ReturnType<typeof instantOf>)).toThrow(OutboxHandlerError);

    const since = instantOf(new Date("2026-12-15T01:00:00.000Z"));
    const plan = planRetiringOccupantHandOver({
      seat: "dev@rig",
      sinceIso: since,
      retiringTag: "gen2",
      taken: [
        { id: "m-before", sender: "a@rig", body: "old", gateAt: "2026-12-15T00:59:59.000Z", messageClass: "content", auditPointer: null },
        { id: "m-life", sender: "a@rig", body: "life", gateAt: "2026-12-15T01:05:00.000Z", messageClass: "lifecycle", auditPointer: null },
        { id: "m-dup", sender: "a@rig", body: "dup", gateAt: "2026-12-15T01:06:00.000Z", messageClass: "content", auditPointer: null },
        { id: "m-keep", sender: "lead@rig", body: "hello", gateAt: "2026-12-15T01:10:00.000Z", messageClass: "nudge", auditPointer: "qitem-1" },
      ],
      attempted: [
        { id: "o-content", messageClass: null },
        { id: "o-cmd", messageClass: "command" },
        { id: "o-nudge", messageClass: "nudge" },
      ],
      carryExists: (id) => id === "m-dup.relaunch-gen2",
    });

    expect(plan.carries).toHaveLength(1);
    expect(must(plan.carries[0]).accept.id).toBe("m-keep.relaunch-gen2");
    expect(must(plan.carries[0]).accept.messageClass).toBe("nudge");
    expect(must(plan.carries[0]).accept.auditPointer).toBe("qitem-1");
    expect(must(plan.carries[0]).accept.body).toContain("m-keep");
    expect(must(plan.carries[0]).accept.body).toContain("hello");
    expect(must(plan.carries[0]).originalId).toBe("m-keep");
    expect(plan.reissueIds).toEqual(["o-content", "o-nudge"]);
  });
});

describe("workspaces-6oe5x F517: queue wake consumption and wait-reminder disposition in domain", () => {
  it("decides wait-reminder disposition, one-shot consumption, repeating-timer exemption, and attached-watchdog consumption", () => {
    expect(matchesWaitReminderPark({ state: "blocked", blockedOn: "b1" }, "b1")).toBe(true);
    expect(matchesWaitReminderPark({ state: "blocked", blockedOn: "b2" }, "b1")).toBe(false);
    expect(matchesWaitReminderPark({ state: "pending", blockedOn: "b1" }, "b1")).toBe(false);
    expect(classifyWaitReminderDisposition({ row: { state: "blocked", blockedOn: "b1" }, expectedBlocker: "b1", hasWatchdogAttachment: false })).toBe("waiting");
    expect(classifyWaitReminderDisposition({ row: { state: "pending", blockedOn: null }, expectedBlocker: "b1", hasWatchdogAttachment: true })).toBe("attached");
    expect(classifyWaitReminderDisposition({ row: undefined, expectedBlocker: "b1", hasWatchdogAttachment: false })).toBe("ended");

    expect(isFailedWakeDelivery("failed")).toBe(true);
    expect(isFailedWakeDelivery("failed:timeout")).toBe(true);
    expect(isFailedWakeDelivery("retained")).toBe(false);
    expect(isFailedWakeDelivery("ok")).toBe(false);
    expect(isFailedWakeDelivery(null)).toBe(false);

    // One-shot consumption: retained does NOT consume; failed/ok/null DO consume
    expect(wakeAttemptConsumesOneShot("retained")).toBe(false);
    expect(wakeAttemptConsumesOneShot("failed")).toBe(true);
    expect(wakeAttemptConsumesOneShot("ok")).toBe(true);
    expect(wakeAttemptConsumesOneShot(null)).toBe(true);

    // Attached watchdog: retained never consumes; failed/failed:* consumes ONLY on one-shot; ok/null consume even on repeating
    expect(wakeAttemptConsumesAttachedWatchdog("retained", false)).toBe(false);
    expect(wakeAttemptConsumesAttachedWatchdog("retained", true)).toBe(false);
    expect(wakeAttemptConsumesAttachedWatchdog("failed", false)).toBe(true);
    expect(wakeAttemptConsumesAttachedWatchdog("failed", true)).toBe(false);
    expect(wakeAttemptConsumesAttachedWatchdog("failed:busy", true)).toBe(false);
    expect(wakeAttemptConsumesAttachedWatchdog("ok", true)).toBe(true);
    expect(wakeAttemptConsumesAttachedWatchdog(null, true)).toBe(true);

    // Selectors deduplicate and preserve repeating vs one-shot semantics
    const q1 = mintQitemId("q1");
    const q2 = mintQitemId("q2");
    expect(isWakeBindingActiveForAttempt({ firedDeliveryStatuses: ["ok"] }, false)).toBe(false);
    expect(isWakeBindingActiveForAttempt({ firedDeliveryStatuses: ["retained"] }, false)).toBe(true);
    expect(isWakeBindingActiveForAttempt({ firedDeliveryStatuses: ["ok"] }, true)).toBe(true);
    expect(
      selectBlockedQitemsForWatchdog(
        [
          { qitemId: q1, kind: "watchdog", armedTransitionId: 1, firedDeliveryStatuses: ["ok"] },
          { qitemId: q1, kind: "watchdog", armedTransitionId: 5, firedDeliveryStatuses: ["retained"] },
          { qitemId: q2, kind: "timer", armedTransitionId: 2, firedDeliveryStatuses: ["failed"] },
        ],
        false,
      ),
    ).toEqual([{ qitemId: q1, kind: "watchdog" }]);

    expect(isAttachedWatchdogLive({ firedDeliveryStatuses: ["failed:timeout"] }, true)).toBe(true);
    expect(isAttachedWatchdogLive({ firedDeliveryStatuses: ["failed:timeout"] }, false)).toBe(false);
    expect(isAttachedWatchdogLive({ firedDeliveryStatuses: ["ok"] }, true)).toBe(false);
    expect(
      selectLiveAttachedWatchdogs(
        [
          { qitemId: q1, state: "blocked", armedTransitionId: 1, firedDeliveryStatuses: ["failed:busy"] },
          { qitemId: q2, state: "blocked", armedTransitionId: 2, firedDeliveryStatuses: ["ok"] },
        ],
        true,
      ),
    ).toEqual([{ qitemId: q1, state: "blocked" }]);

    // Alignment with projectParkWakeStatus
    const projected = projectParkWakeStatus({
      kind: "watchdog",
      ref: "job-1",
      armedTransitionId: 1,
      fired: { deliveryStatus: "retained" },
      rowState: "blocked",
      repeating: false,
      bindingLive: true,
      expiresAt: undefined,
    });
    expect(projected.live).toBe(true);
    expect(projected.unconsumed).toBe(false);
  });
});

describe("workspaces-6oe5x F518: hc delivery outcome classifier, predicates, and blocked-dialog policy in domain", () => {
  const baseEvidence: HcEvidence = {
    screenRead: true,
    tokenOnScreen: false,
    turnStarted: false,
    restarted: false,
    atRestNoTurn: true,
    commandLed: false,
    screenUnchanged: true,
    pasteEchoes: true,
  };
  const pending: HcPendingSend = {
    version: 1,
    seat: "dev@rig",
    address: "addr-1",
    token: "tok-1",
    sendStartedAtMs: 10_000,
    preTurn: 3,
    preStatus: "idle",
    preReported: true,
    commandLed: false,
    preScreen: "abc",
    pasteEchoes: true,
  };

  it("owns classifyEvidence (all 8 rows), coreRestartedAfterSend, turnAdvanced, noTurnSince, definiteRefusal, and defaultBlockedPolicy", () => {
    expect(CORE_RESTART_MARGIN_MS).toBe(2_000);
    expect(classifyEvidence({ ...baseEvidence, screenRead: false })).toEqual({ state: "waiting", cause: "screen_unreadable" });
    expect(classifyEvidence({ ...baseEvidence, turnStarted: true, tokenOnScreen: true })).toEqual({ state: "delivered" });
    expect(classifyEvidence({ ...baseEvidence, tokenOnScreen: true })).toEqual({ state: "waiting", cause: "text_present_no_turn" });
    expect(classifyEvidence({ ...baseEvidence, turnStarted: true })).toEqual({ state: "waiting", cause: "turn_without_token" });
    expect(classifyEvidence({ ...baseEvidence, restarted: true })).toEqual({ state: "gone" });
    expect(classifyEvidence({ ...baseEvidence, restarted: true, commandLed: true })).toEqual({ state: "waiting", cause: "restart_unsettled" });
    expect(classifyEvidence({ ...baseEvidence, held: "open" })).toEqual({ state: "waiting", cause: "held_by_core" });
    expect(classifyEvidence({ ...baseEvidence, held: "lost" })).toEqual({ state: "waiting", cause: "held_send_lost" });
    expect(classifyEvidence(baseEvidence)).toEqual({ state: "waiting", cause: "queued_in_core" });

    expect(coreRestartedAfterSend(10_000, 11_999)).toBe(false);
    expect(coreRestartedAfterSend(10_000, 12_000)).toBe(true);
    expect(coreRestartedAfterSend(10_000, null)).toBe(false);

    expect(turnAdvanced(pending, { turn: 4 })).toBe(true);
    expect(turnAdvanced(pending, { turn: 3 })).toBe(false);
    expect(turnAdvanced({ ...pending, preStatus: "working" }, { turn: 4 })).toBe(false);
    expect(turnAdvanced({ ...pending, preReported: false }, { turn: 4 })).toBe(false);

    expect(noTurnSince(pending, { status: { state: "idle" }, turn: 3 })).toBe(true);
    expect(noTurnSince(pending, { status: { state: "done" }, turn: 3 })).toBe(true);
    expect(noTurnSince(pending, { status: { state: "working" }, turn: 3 })).toBe(false);
    expect(noTurnSince(pending, { status: { state: "idle" }, turn: 4 })).toBe(false);
    expect(noTurnSince({ ...pending, preStatus: null }, { status: { state: "idle" }, turn: 3 })).toBe(false);

    expect(definiteRefusal("session_not_found", "gone")?.state).toBe("not_delivered");
    expect(definiteRefusal("seat_blocked", "dialog")).toMatchObject({ state: "not_delivered", reason: "blocked" });
    expect(definiteRefusal("typing_guard_enabled", "guard")).toMatchObject({ state: "not_delivered", reason: "guard_refused" });
    expect(definiteRefusal("hc_refused", "the core declined: bad")).toMatchObject({ state: "not_delivered", reason: "refused", code: "hc_refused" });
    // pocg.33 (F609): the code decides, never the adapter's wording; an unclassified failure that reads like a refusal is silence.
    expect(definiteRefusal("unknown", "hc refused: bad")).toBeNull();
    expect(definiteRefusal("unknown", "timed out")).toBeNull();

    expect(defaultBlockedPolicy({ leaseOrigin: () => "human" }, "dev@rig")).toBe("allow");
    expect(defaultBlockedPolicy({ leaseOrigin: () => "automatic" }, "dev@rig")).toBe("refuse");
    expect(defaultBlockedPolicy({ leaseOrigin: () => null }, "dev@rig")).toBe("refuse");
    expect(defaultBlockedPolicy(undefined, "dev@rig")).toBe("refuse");
    expect(defaultBlockedPolicy({ leaseOrigin: () => { throw new Error("boom"); } }, "dev@rig")).toBe("refuse");
  });
});
