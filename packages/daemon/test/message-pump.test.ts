import { clockFromDate } from "./helpers/clock-from-date.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { CodexSeatHop, type CodexHopDeps } from "../src/adapters/seat-hops.js";
import { conversationId, type CodexSeatServer } from "../src/domain/seat-messaging/codex-seat-server.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import { sameIdRetryIsUnsafe } from "../src/domain/session-transport.js";
import { replaceKeyOf } from "../src/domain/seat-messaging/replace-key.js";
// Seat Messaging S3, the pump core, against a stub gate (census-delivery-guarantees-20261101, part 2, "The pump"). A database is real;
// the gate and the hop are stubs, because which runtimes have a real gate waits on M1-M10. Clocks start far from wall clock, so a pump
// that read Date.now() instead of its clock would attempt or skip on the wrong schedule and fail here.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { ATTEMPT_BACKOFF_MS, MessagePump, PREVIOUS_OCCUPANT_LABEL, PUMP_PAUSE_RECHECK_MS, nextAttemptDelayMs, type MessagePumpDeps } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { PumpHandOff, type MessageHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MESSAGE_LANES } from "../src/domain/seat-messaging/message-store.js";
import { partId } from "../src/domain/seat-messaging/long-message.js";
import { messageId, type GateLookup, type GateRecord, type LastHop, type LastHopResult, type MessageId, type PumpCustody, type SeatGate, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { MessageObligations, type HeldMessages, type HoldStatus, type SeatDirectory, type SeatFate, type SenderReturn, type SenderReturnResult } from "../src/domain/seat-messaging/pump-ports.js";
import { MESSAGE_STUCK_AFTER_MS, SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { must } from "./helpers/must.js";

const T0 = 7_000_000;  // 1970: far from wall clock on purpose
const MIN = 60_000;

class StubGate implements SeatGate {
  readonly version = 3;
  readonly seen: Map<string, GateRecord> = new Map();
  lookups = 0;
  answer: GateLookup | "throw" | null = null;
  record(id: MessageId, nonce: string | null = null): void { this.seen.set(id, gateRecordAt(id, "1970-01-01T02:00:00.000Z", nonce)); }
  lookup(_seat: string, id: MessageId): Promise<GateLookup> {
    this.lookups++;
    if (this.answer === "throw") return Promise.reject(new Error("gate read blew up"));
    if (this.answer) return Promise.resolve(this.answer);
    const record = this.seen.get(id);
    return Promise.resolve(record ? { kind: "seen", record } : { kind: "not_seen" });
  }
}

class StubHop implements LastHop {
  readonly calls: SeatMessage[] = [];
  readonly custody: PumpCustody[] = [];
  afterReceived?: (message: SeatMessage) => Promise<void>;
  forget?: (seat: string) => void;
  result: LastHopResult | "throw" | Promise<LastHopResult> = { kind: "sent" };
  async attempt(message: SeatMessage, custody: PumpCustody): Promise<LastHopResult> {
    this.calls.push(message);
    this.custody.push(custody);
    if (this.result === "throw") throw new Error("hop blew up");
    return this.result;
  }
}

class World {
  now = T0;
  readonly gate = new StubGate();
  readonly hop = new StubHop();
  readonly fates: Map<string, SeatFate> = new Map();
  readonly holds: Map<string, HoldStatus> = new Map();
  readonly returned: { id: string; sender: string; reason: string }[] = [];
  returnResult: SenderReturnResult | "throw" = { kind: "returned", qitemId: mintQitemId("qitem-back") };
  ungated: Set<string> = new Set();
  readonly directory: SeatDirectory = { fate: (seat) => this.fates.get(seat) ?? { kind: "live", occupantGeneration: null } };
  readonly seatHolds: Map<string, HoldStatus> = new Map();
  readonly held: HeldMessages = { status: (binding, seat) => (binding ? this.holds.get(binding.nodeId) : this.seatHolds.get(seat)) ?? "held" };
  readonly senders: SenderReturn = {
    returnToSender: (m, reason) => {
      if (this.returnResult === "throw") return Promise.reject(new Error("queue busy"));
      this.returned.push({ id: m.id, sender: m.sender, reason });
      return Promise.resolve(this.returnResult);
    },
  };
  deps(store: MessageStore): MessagePumpDeps {
    return {
      store, directory: this.directory, held: this.held, senders: this.senders, clock: { now: () => instantOf(new Date(this.now)) }, sleep: nodeSleep, timers: nodeTimerPort, log: () => undefined,
      ports: { gateFor: (s) => (this.ungated.has(s) ? null : this.gate), hopFor: (s) => (this.ungated.has(s) ? null : this.hop) },
    };
  }
}

const row = (db: Database.Database, id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown>;

/** Recreate a pre-custody direct claim against a pump-owned row to test settlement of historical overlap. */
function seedLegacyNativeWrite(db: Database.Database, outbox: OutboxHandler, id: string): void {
  const before = db.prepare("SELECT attempts, message_pump_owned FROM outbox_entries WHERE outbox_id = ?").get(id) as { attempts: number; message_pump_owned: number };
  db.prepare("UPDATE outbox_entries SET message_pump_owned = 0 WHERE outbox_id = ?").run(id);
  const custody = outbox.claimDelivery([id]);
  expect(custody).not.toBeNull();
  db.prepare("UPDATE outbox_entries SET attempts = ?, message_pump_owned = ? WHERE outbox_id = ?").run(before.attempts, before.message_pump_owned, id);
  expect(outbox.claimNative(id, "nonce", new Date(T0).toISOString(), null, must(custody))).toBe(true);
}

describe("the message pump", () => {
  let db: Database.Database;
  let store: MessageStore;
  let w: World;
  let pump: MessagePump;
  const SEAT = "dev@r";
  const accept = (id: string, seat = SEAT, extra: { occupantGeneration?: string; sender?: string } = {}) =>
    store.accept({ messageClass: "content", id: messageId(id), seat, sender: extra.sender ?? "lead@r", body: `body of ${id}`, occupantGeneration: extra.occupantGeneration }, targetNode.noLocalNode());
  const hold = (id: string, nodeId = "n1", seat = SEAT, messageClass: "lifecycle" | "content" = "content") => new OutboxHandler(db).retain(
    { outboxId: id, senderSession: "lead@r", destinationSession: seat, body: `held ${id}`, messageClass }, { nodeId: mintNodeId(nodeId), session: seat, occupant: "g1", pane: null });

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    store = new MessageStore(db);
    w = new World();
    pump = new MessagePump(w.deps(store));
  });

  it("keeps a damaged message from sending while other seats continue", async () => {
    accept("damaged");
    accept("healthy", "other@r");
    db.prepare("UPDATE outbox_entries SET attempts = ? WHERE outbox_id = 'damaged'").run(Buffer.from([1]));
    const logs: string[] = [];
    pump = new MessagePump({ ...w.deps(store), log: (line) => { logs.push(line); } });
    await pump.tick();
    expect(w.hop.calls.flatMap((message) => message.ids)).toEqual([messageId("healthy")]);
    expect(logs.some((line) => line.includes("stored_numeric_unavailable"))).toBe(true);
  });

  describe("id10 delivery path after the gate receipt", () => {
    it("records a native delivery for a real direct row", () => {
      const first = new OutboxHandler(db);
      first.record({ messageClass: "content", outboxId: "direct-first-native", senderSession: "lead@r", destinationSession: SEAT, body: "body" }, targetNode.noLocalNode());
      seedLegacyNativeWrite(db, first, "direct-first-native");
      expect(first.completeNativeWrite("direct-first-native")).toBe(true);
      const sweep = new OutboxHandler(db);
      expect(sweep.settleNative("direct-first-native", "delivered", { path: "native", evidence: "native_transcript" })).toBe(true);
      expect(sweep.getById("direct-first-native")).toMatchObject({ deliveryState: "delivered", deliveryPath: "native" });
    });
    it("records the known fallback path for a direct native row", () => {
      const outbox = new OutboxHandler(db);
      outbox.record({ messageClass: "content", outboxId: "direct-first-fallback", senderSession: "lead@r", destinationSession: SEAT, body: "body" }, targetNode.noLocalNode());
      seedLegacyNativeWrite(db, outbox, "direct-first-fallback");
      expect(outbox.completeNativeWrite("direct-first-fallback")).toBe(true);
      expect(outbox.settleNative("direct-first-fallback", "failed", { path: "native", evidence: "native_unconfirmed" })).toBe(true);
      expect(outbox.settleFallback("direct-first-fallback", "delivered", { path: "tmux", evidence: "render_verified" })).toBe(true);
      expect(outbox.getById("direct-first-fallback")).toMatchObject({ deliveryState: "delivered", deliveryPath: "tmux" });
    });
    it("keeps a legacy pump-owned native row unattributed after a database connection restarts", () => {
      const dir = mkdtempSync(join(tmpdir(), "id10-first-claim-"));
      const path = join(dir, "outbox.sqlite");
      let disk = createDb(path);
      try {
        migrate(disk, ALL_MIGRATIONS);
        const messages = new MessageStore(disk);
        messages.accept({ messageClass: "content", id: messageId("restart-direct"), seat: SEAT, sender: "lead@r", body: "body" }, targetNode.noLocalNode());
        const first = new OutboxHandler(disk);
        seedLegacyNativeWrite(disk, first, "restart-direct");
        expect(first.completeNativeWrite("restart-direct")).toBe(true);
        disk.close();
        disk = createDb(path);
        const sweep = new OutboxHandler(disk);
        expect(sweep.settleNative("restart-direct", "delivered", { path: "native", evidence: "native_transcript" })).toBe(true);
        expect(sweep.getById("restart-direct")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
      } finally { if (disk.open) disk.close(); rmSync(dir, { recursive: true, force: true }); }
    });
    it.each(["native", "fallback", "hc"] as const)("keeps %s settlement unattributed after a returned pump claim", (path) => {
      accept("returned-claim");
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + MIN)).not.toBeNull();
      store.releaseClaim(messageId("returned-claim"));
      const outbox = new OutboxHandler(db);
      expect(outbox.getById("returned-claim")).toMatchObject({ messageState: "attempting", attempts: 0 });
      expect(outbox.claimDelivery(["returned-claim"])).toBeNull();
      if (path === "hc") {
        outbox.markIndeterminate("returned-claim", { path: "hc", evidence: "outcome_unknown" });
        expect(outbox.settleHcUnsettled("returned-claim", "delivered", { path: "hc", evidence: "verified_after_wait" })).toBe(true);
      } else {
        seedLegacyNativeWrite(db, outbox, "returned-claim");
        expect(outbox.completeNativeWrite("returned-claim")).toBe(true);
        if (path === "fallback") {
          expect(outbox.settleNative("returned-claim", "failed", { path: "native", evidence: "native_unconfirmed" })).toBe(true);
          expect(outbox.settleFallback("returned-claim", "delivered", { path: "tmux", evidence: "render_verified" })).toBe(true);
        } else {
          expect(outbox.settleNative("returned-claim", "delivered", { path: "native", evidence: "native_transcript" })).toBe(true);
        }
      }
      expect(outbox.getById("returned-claim")).toMatchObject({ deliveryState: "delivered", deliveryPath: null, attempts: 0 });
    });
    it("keeps the existing retry decision while a first write awaits receipt", async () => {
      accept("pending-retry-decision");
      const outbox = new OutboxHandler(db);
      w.hop.result = { kind: "sent", delivery: { path: "native" } };
      await pump.tick();
      expect(sameIdRetryIsUnsafe(outbox.getById("pending-retry-decision"))).toBe(false);
    });
    it("retains the operational label and retry safety of a multiply attempted cancelled row", () => {
      accept("cancel-overlap");
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + MIN)).not.toBeNull();
      const outbox = new OutboxHandler(db);
      expect(outbox.claimDelivery(["cancel-overlap"])).toBeNull();
      expect(store.cancel(messageId("cancel-overlap"), "cancelled", instantOf(new Date(T0)))).toBe(true);
      expect(outbox.getById("cancel-overlap")).toMatchObject({ deliveryPath: "none", ackEvidence: "superseded" });
      expect(sameIdRetryIsUnsafe(outbox.getById("cancel-overlap"))).toBe(true);
    });
    it.each([
      { mode: "socket", path: "native", fallback: null },
      { mode: "paste", path: "hc", fallback: null },
      { mode: "socket-then-paste", path: "hc", fallback: "socket_wrote_nothing" },
    ])("records $mode from the actual Codex hop", async ({ mode, path, fallback }) => {
      const writes: string[] = [];
      const server: CodexSeatServer = {
        look: () => Promise.resolve({ kind: "open", conversation: { id: conversationId("thread"), runningTurn: null, queued: [], atInputPoint: true } }),
        enqueue: () => { writes.push("socket"); return Promise.resolve(mode === "socket" ? "written" : "nothing_written"); },
        steer: () => Promise.resolve("nothing_written"),
      };
      const client: CodexHopDeps["client"] = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
        ? { state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" } }
        : { text: "› Ask Codex to do anything\n\n  GPT-6-Sol default · /work\n" }) as T) };
      const input = { submitText: vi.fn(() => { writes.push("paste"); return Promise.resolve({ ok: true as const }); }), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })) };
      const deps: CodexHopDeps = {
        rows: store, client, input,
        guard: { target: () => ({ nodeId: mintNodeId("n"), session: SEAT, occupant: "generation-1", pane: null }), operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
        ...(mode === "paste" ? {} : { socket: server, inRollout: () => false }),
      };
      const hop = new CodexSeatHop(deps);
      pump = new MessagePump({ ...w.deps(store), ports: { gateFor: () => w.gate, hopFor: () => hop } });
      accept("id10-path");
      await pump.tick();
      expect(writes).toEqual(mode === "socket" ? ["socket"] : mode === "paste" ? ["paste"] : ["socket", "paste"]);
      w.gate.record(messageId("id10-path"), store.nonceOf(messageId("id10-path")));
      await pump.tick();
      expect(new OutboxHandler(db).getById("id10-path")).toMatchObject({ deliveryState: "delivered", deliveryPath: path, ackEvidence: "gate_seen", ackDetail: fallback });
    });
    it("leaves native settlement unattributed after two pump claims", () => {
      accept("overlap-native");
      const head = must(store.headOf(SEAT));
      expect(store.claimAttempts([head], T0 + MIN)).not.toBeNull();
      const outbox = new OutboxHandler(db);
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + 2 * MIN)).not.toBeNull();
      seedLegacyNativeWrite(db, outbox, "overlap-native");
      expect(outbox.completeNativeWrite("overlap-native")).toBe(true);
      expect(outbox.isNativePending("overlap-native")).toBe(true);
      expect(outbox.listNativePending().map((entry) => entry.outboxId)).toContain("overlap-native");
      expect(outbox.getById("overlap-native")).toMatchObject({ deliveryPath: "native", ackEvidence: "native_written" });
      expect(sameIdRetryIsUnsafe(outbox.getById("overlap-native"))).toBe(true);
      outbox.closeMessageState("overlap-native");
      expect(outbox.settleNative("overlap-native", "delivered", { path: "native", evidence: "native_transcript" })).toBe(true);
      expect(outbox.getById("overlap-native")).toMatchObject({ deliveryState: "delivered", deliveryPath: null, attempts: 2 });
      expect(sameIdRetryIsUnsafe(outbox.getById("overlap-native"))).toBe(true);
      expect(outbox.listNativePending().map((entry) => entry.outboxId)).not.toContain("overlap-native");
    });

    it("keeps retry decisions for a multi-attempt pump-owned failure", () => {
      accept("overlap-refused");
      const head = must(store.headOf(SEAT));
      expect(store.claimAttempts([head], T0 + MIN)).not.toBeNull();
      const outbox = new OutboxHandler(db);
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + 2 * MIN)).not.toBeNull();
      const row = outbox.markFailed("overlap-refused", { path: "tmux", evidence: "send_failed" });
      expect(row).toMatchObject({ deliveryState: "failed", deliveryPath: "tmux", attempts: 2 });
      expect(sameIdRetryIsUnsafe(row)).toBe(false);
    });

    it("keeps hc sweep operational before settling a multiply attempted row without attribution", () => {
      accept("overlap-hc");
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + MIN)).not.toBeNull();
      const outbox = new OutboxHandler(db);
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + 2 * MIN)).not.toBeNull();
      const pending = outbox.markIndeterminate("overlap-hc", { path: "hc", evidence: "outcome_unknown" });
      expect(pending).toMatchObject({ deliveryState: "indeterminate", deliveryPath: "hc" });
      expect(sameIdRetryIsUnsafe(pending)).toBe(true);
      expect(outbox.listHcSweepable().map((entry) => entry.outboxId)).toContain("overlap-hc");
      expect(outbox.settleHcUnsettled("overlap-hc", "delivered", { path: "hc", evidence: "verified_after_wait" })).toBe(true);
      expect(outbox.getById("overlap-hc")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
      expect(sameIdRetryIsUnsafe(outbox.getById("overlap-hc"))).toBe(true);
    });

    it("preserves native fallback custody but not an ambiguous final path", () => {
      accept("overlap-fallback");
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + MIN)).not.toBeNull();
      const outbox = new OutboxHandler(db);
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + 2 * MIN)).not.toBeNull();
      seedLegacyNativeWrite(db, outbox, "overlap-fallback");
      expect(outbox.completeNativeWrite("overlap-fallback")).toBe(true);
      expect(outbox.settleNative("overlap-fallback", "failed", { path: "native", evidence: "native_unconfirmed" })).toBe(true);
      expect(outbox.getById("overlap-fallback")).toMatchObject({ deliveryState: "failed", deliveryPath: "native" });
      expect(sameIdRetryIsUnsafe(outbox.getById("overlap-fallback"))).toBe(true);
      expect(outbox.settleFallback("overlap-fallback", "delivered", { path: "hc", evidence: "render_verified" })).toBe(true);
      expect(outbox.getById("overlap-fallback")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
      expect(sameIdRetryIsUnsafe(outbox.getById("overlap-fallback"))).toBe(true);
    });

    it("does not trust an unproven legacy path without a recorded write", () => {
      accept("legacy-label");
      const head = must(store.headOf(SEAT));
      expect(store.claimAttempts([head], T0 + MIN)).not.toBeNull();
      db.prepare("UPDATE outbox_entries SET delivery_path = 'hc' WHERE outbox_id = ?").run("legacy-label");
      const nonce = store.nonceOf(messageId("legacy-label"));
      expect(store.recordReceived(gateRecordAt(messageId("legacy-label"), "1970-01-01T02:00:00.000Z", nonce), 3)).toBe(true);
      expect(new OutboxHandler(db).getById("legacy-label")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });

    it("keeps path unknown when a receipt lands before the write record", () => {
      accept("receipt-first");
      const head = must(store.headOf(SEAT));
      expect(store.claimAttempts([head], T0 + MIN)).not.toBeNull();
      const nonce = store.nonceOf(messageId("receipt-first"));
      expect(store.recordReceived(gateRecordAt(messageId("receipt-first"), "1970-01-01T02:00:00.000Z", nonce), 3)).toBe(true);
      store.recordSent(messageId("receipt-first"), { path: "native" });
      expect(new OutboxHandler(db).getById("receipt-first")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });

    it("keeps path unknown after a transport reports an uncertain write", async () => {
      accept("uncertain");
      w.hop.result = { kind: "paused", reason: "busy", writeUncertain: true };
      await pump.tick();
      w.gate.record(messageId("uncertain"), store.nonceOf(messageId("uncertain")));
      await pump.tick();
      expect(new OutboxHandler(db).getById("uncertain")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });

    it("keeps path unknown if receipt arrives during a retry after a proven write", async () => {
      accept("in-flight-retry");
      w.hop.result = { kind: "sent", delivery: { path: "native" } };
      await pump.tick();
      expect(new OutboxHandler(db).getById("in-flight-retry")?.deliveryPath).toBeNull();
      const head = must(store.headOf(SEAT));
      expect(store.claimAttempts([head], T0 + MIN)).not.toBeNull();
      expect(new OutboxHandler(db).getById("in-flight-retry")).toMatchObject({ deliveryPath: null, ackDetail: null });
      const nonce = store.nonceOf(messageId("in-flight-retry"));
      expect(store.recordReceived(gateRecordAt(messageId("in-flight-retry"), "1970-01-01T02:00:00.000Z", nonce), 3)).toBe(true);
      expect(new OutboxHandler(db).getById("in-flight-retry")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });

    it.each([false, true])("keeps path unknown after a prior busy pause (possible write: %s)", async (writeUncertain) => {
      accept("busy-before-write");
      w.hop.result = { kind: "paused", reason: "busy", ...(writeUncertain ? { writeUncertain: true } : {}) };
      await pump.tick();
      w.now += 2 * MIN;
      w.hop.result = { kind: "sent", delivery: { path: "native" } };
      await pump.tick();
      w.gate.record(messageId("busy-before-write"), store.nonceOf(messageId("busy-before-write")));
      await pump.tick();
      expect(new OutboxHandler(db).getById("busy-before-write")).toMatchObject({ deliveryState: "delivered", deliveryPath: null, ackDetail: null });
    });

    it("keeps path unknown after a given-back claim", async () => {
      accept("given-back");
      expect(store.claimAttempts([must(store.headOf(SEAT))], T0 + MIN)).not.toBeNull();
      store.releaseClaim(messageId("given-back"));
      expect(store.headOf(SEAT)).toMatchObject({ state: "attempting", attempts: 0 });
      w.hop.result = { kind: "sent", delivery: { path: "native" } };
      await pump.tick();
      w.gate.record(messageId("given-back"), store.nonceOf(messageId("given-back")));
      await pump.tick();
      expect(new OutboxHandler(db).getById("given-back")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });

    it("does not restore path proof after the message store restarts", async () => {
      accept("store-restart");
      w.hop.result = { kind: "sent", delivery: { path: "native" } };
      await pump.tick();
      const nonce = store.nonceOf(messageId("store-restart"));
      const restarted = new MessageStore(db);
      expect(restarted.recordReceived(gateRecordAt(messageId("store-restart"), "1970-01-01T02:00:00.000Z", nonce), 3)).toBe(true);
      expect(new OutboxHandler(db).getById("store-restart")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });

    it("does not assign a path after an uncertain write is retried successfully", async () => {
      accept("uncertain-retry");
      w.hop.result = { kind: "paused", reason: "busy", writeUncertain: true };
      await pump.tick();
      w.now += 2 * MIN;
      w.hop.result = { kind: "sent", delivery: { path: "hc" } };
      await pump.tick();
      w.gate.record(messageId("uncertain-retry"), store.nonceOf(messageId("uncertain-retry")));
      await pump.tick();
      expect(new OutboxHandler(db).getById("uncertain-retry")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });

    it("keeps path unknown when different successful attempts might have arrived", async () => {
      accept("mixed");
      w.hop.result = { kind: "sent", delivery: { path: "native" } };
      await pump.tick();
      w.now += 2 * MIN;
      w.hop.result = { kind: "sent", delivery: { path: "hc" } };
      await pump.tick();
      w.gate.record(messageId("mixed"), store.nonceOf(messageId("mixed")));
      await pump.tick();
      expect(new OutboxHandler(db).getById("mixed")).toMatchObject({ deliveryState: "delivered", deliveryPath: null });
    });
  });

  describe("attempts", () => {
    it("attempts a new message at once, and sending alone settles nothing: only a gate record moves it to received", async () => {
      accept("m1");
      await pump.tick();
      expect(w.hop.calls.map((c) => [c.ids, c.seat, c.body, c.messageClass, c.lane])).toEqual([[["m1"], SEAT, "body of m1", "content", 2]]);
      expect(row(db, "m1")).toMatchObject({ message_state: "attempting", attempts: 1, delivery_state: "pending" });

      const nonce = must(store.nonceOf(messageId("m1")));
      w.gate.record(messageId("m1"), nonce);
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "received", delivery_state: "delivered", ack_evidence: "gate_seen", message_gate_version: 3, gate_nonce: nonce });
      expect(row(db, "m1")["delivered_at"]).toBe("1970-01-01T02:00:00.000Z");
      expect(w.hop.calls).toHaveLength(1);
    });

    it("a record that names another id is not this message's record, and settles neither row", async () => {
      accept("m1");
      accept("m2");
      await pump.tick();
      w.gate.answer = { kind: "seen", record: gateRecordAt(messageId("m2"), "1970-01-01T02:00:00.000Z") };
      await pump.tick();
      expect(row(db, "m1")["message_state"]).toBe("attempting");
      expect(row(db, "m2")["message_state"]).toBe("accepted");
    });

    it("a record under another nonce is forged: the real message has not arrived, and the pump keeps going", async () => {
      accept("m1");
      await pump.tick();
      w.gate.record(messageId("m1"), "f".repeat(32));
      w.now += 2 * MIN;
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "attempting", attempts: 2 });
    });

    it("looks up before every attempt: a record a live recovery found costs no resend", async () => {
      accept("m1");
      await pump.tick();
      w.now += 2 * MIN;
      w.gate.record(messageId("m1"), store.nonceOf(messageId("m1")));
      await pump.tick();
      expect(w.hop.calls).toHaveLength(1);
      expect(row(db, "m1")["message_state"]).toBe("received");
    });

    it("a repeat carries the same id and body", async () => {
      accept("m1");
      await pump.tick();
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      expect(w.hop.calls.map((c) => [c.ids[0], c.body])).toEqual([["m1", "body of m1"], ["m1", "body of m1"]]);
    });

    it("backs off 2, 5, then 15 minutes, and stays capped at 15", async () => {
      expect(ATTEMPT_BACKOFF_MS).toEqual([2 * MIN, 5 * MIN, 15 * MIN]);
      expect([1, 2, 3, 4, 50].map((n) => nextAttemptDelayMs(n))).toEqual([2 * MIN, 5 * MIN, 15 * MIN, 15 * MIN, 15 * MIN]);
      accept("m1");
      await pump.tick();
      let attempts = 1;
      for (const wait of [2 * MIN, 5 * MIN, 15 * MIN, 15 * MIN]) {
        w.now += wait - 1;
        await pump.tick();
        expect(w.hop.calls, `one ms before ${String(wait)}`).toHaveLength(attempts);
        w.now += 1;
        await pump.tick();
        attempts++;
        expect(w.hop.calls, `at ${String(wait)}`).toHaveLength(attempts);
      }
    });

    it("keeps one attempt in flight per seat, while another seat goes on", async () => {
      accept("m1");
      accept("o1", "qa@r");
      let finish!: (r: LastHopResult) => void;
      const hop = new StubHop();
      hop.result = new Promise<LastHopResult>((r) => { finish = r; });
      const other = new StubHop();
      pump = new MessagePump({ ...w.deps(store), ports: { gateFor: () => w.gate, hopFor: (s) => (s === SEAT ? hop : other) } });
      const first = pump.tick();
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
      w.now += 60 * MIN;
      await pump.tick();  // m1's attempt has not returned, and its next time has passed
      expect(hop.calls).toHaveLength(1);
      expect(other.calls.map((c) => c.ids[0])).toEqual(["o1", "o1"]);
      finish({ kind: "sent" });
      await first;
      await pump.tick();
      expect(hop.calls).toHaveLength(2);
    });

    it("is FIFO per seat: the next message waits for the head's record, and goes in the same pass once it comes", async () => {
      accept("m1");
      accept("m2");
      await pump.tick();
      w.now += 60 * MIN;
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m1", "m1"]);
      expect(row(db, "m2")).toMatchObject({ message_state: "accepted", attempts: 0 });
      w.gate.record(messageId("m1"));
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m1", "m1", "m2"]);
    });

    it("leaves a row that is not a message alone, and a seat with no gate alone", async () => {
      new OutboxHandler(db).record({ messageClass: "content", outboxId: "plain", senderSession: "a@r", destinationSession: SEAT, body: "x" }, targetNode.noLocalNode());
      w.ungated.add("ungated@r");
      accept("u1", "ungated@r");
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      expect(row(db, "plain")["message_state"]).toBeNull();
      expect(row(db, "u1")).toMatchObject({ message_state: "accepted", attempts: 0, next_attempt_at: null });
    });

    it("holds an ambiguous no-node seat and still delivers another seat in the same pass", async () => {
      const ambiguous = "ambiguous@r";
      w.ungated.add(ambiguous);
      w.fates.set(ambiguous, { kind: "ambiguous" });
      accept("ambiguous-message", ambiguous);
      accept("other-message", SEAT);
      await pump.tick();
      expect(store.headOf(ambiguous)?.pauseReason).toBe("target_ambiguous");
      expect(w.hop.calls.map((call) => call.ids[0])).toEqual(["other-message"]);
      expect(w.returned).toEqual([]);
      expect(row(db, "ambiguous-message")).toMatchObject({ message_state: "attempting", attempts: 0 });
      w.gate.record(messageId("other-message"));
      await pump.tick();
      expect(row(db, "other-message")["message_state"]).toBe("received");
    });

    it("health names an ambiguous target instead of reporting no gate", () => {
      const ambiguous = "ambiguous@r";
      w.ungated.add(ambiguous);
      accept("ambiguous-health", ambiguous);
      store.recordGateUnavailable(messageId("ambiguous-health"), w.now + 1000, "target_ambiguous");
      const health = new SeatMessagingHealthSource(store, w.deps(store).ports, clockFromDate(() => new Date(Date.now() + MESSAGE_STUCK_AFTER_MS + 60_000)));
      const notices = JSON.stringify(health.coverage());
      expect(notices).toMatch(/more than one live seat/i);
      expect(notices).not.toContain("declares no gate");
    });

    it.each([
      ["no local node", targetNode.noLocalNode(), 1],
      ["legacy target", targetNode.unrecorded("legacy row"), 1],
      ["unowned no local node", targetNode.noLocalNode(), 0],
      ["unowned legacy target", targetNode.unrecorded("legacy row"), 0],
      ["recorded node", targetNode.node(mintNodeId("node-1")), 1],
      ["unowned recorded node", targetNode.node(mintNodeId("node-1")), 0],
    ] as const)("holds %s when its contextual fate is ambiguous", async (_label, target, owned) => {
      const seat = "ambiguous@r";
      w.ungated.add(seat);
      w.fates.set(seat, { kind: "ambiguous" });
      store.accept({ messageClass: "content", id: messageId("matrix"), seat, sender: "lead@r", body: "body" }, target);
      db.prepare("UPDATE outbox_entries SET message_pump_owned = ? WHERE outbox_id = ?").run(owned, "matrix");
      await pump.tick();
      expect(store.headOf(seat)?.pauseReason).toBe("target_ambiguous");
      expect(w.hop.calls).toEqual([]);
      expect(w.returned).toEqual([]);
    });

    it.each(["contextual", "name"] as const)("holds when %s fate alone is ambiguous", async (ambiguousAt) => {
      const seat = "ambiguous@r";
      w.ungated.add(seat);
      const directory: SeatDirectory = { fate: (_seat, target) =>
        (ambiguousAt === "contextual") === (target !== undefined)
          ? { kind: "ambiguous" } : { kind: "live", occupantGeneration: null } };
      pump = new MessagePump({ ...w.deps(store), directory });
      accept("one-ambiguity", seat);
      await pump.tick();
      expect(store.headOf(seat)?.pauseReason).toBe("target_ambiguous");
      expect(w.returned).toEqual([]);
    });
  });

  describe("FIFO per seat per lane", () => {
    const inLane = (id: string, lane: 0 | 1 | 2) => store.accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: "lead@r", body: id, lane }, targetNode.noLocalNode());

    it("the lowest open lane goes first, whatever was accepted first, and each lane is FIFO in itself", async () => {
      inLane("c1", MESSAGE_LANES.content);
      inLane("p1", MESSAGE_LANES.compaction);
      inLane("s1", MESSAGE_LANES.startup);
      inLane("s2", MESSAGE_LANES.startup);
      await pump.tick();
      for (const id of ["s1", "s2", "p1"]) {
        w.gate.record(messageId(id));
        await pump.tick();
      }
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["s1", "s2", "p1", "c1"]);
    });

    it("content waits while a startup message is open, for as long as it takes", async () => {
      inLane("c1", MESSAGE_LANES.content);
      inLane("s1", MESSAGE_LANES.startup);
      await pump.tick();
      w.now += 600 * MIN;
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["s1", "s1"]);
      expect(row(db, "c1")["attempts"]).toBe(0);
    });

    it("a row defaults to the content lane", () => {
      accept("m1");
      expect(row(db, "m1")["lane"]).toBe(2);
    });
  });

  describe("a wake group (S4 design, N2): N rows, one text, one marker each", () => {
    let handOff: PumpHandOff;
    const wake = (id: string, seat = SEAT) => new OutboxHandler(db).record({ messageClass: "content", outboxId: id, senderSession: "lead@r", destinationSession: seat, body: `wake ${id}`, auditPointer: `q-${id}` }, targetNode.noLocalNode());
    const pair = async () => { wake("w1"); wake("w2"); handOff.adoptClaimed(["w1", "w2"]); await settle(); };
    const settle = () => new Promise((r) => setImmediate(r));
    beforeEach(() => { handOff = new PumpHandOff(store, pump, w.deps(store).ports); });

    it("goes out as one attempt: one text, every id, each row counted once", async () => {
      await pair();
      expect(w.hop.calls.map((c) => [c.ids, c.body])).toEqual([[["w1", "w2"], "wake w1\nwake w2"]]);
      expect(w.hop.custody.map((claim) => claim.ids)).toEqual([["w1", "w2"]]);
      expect([row(db, "w1")["attempts"], row(db, "w2")["attempts"]]).toEqual([1, 1]);
      expect(store.nonceOf(messageId("w2"))).not.toBeNull();
    });

    it("the text is in staging order whichever row started the delivery", async () => {
      wake("w1"); wake("w2");
      handOff.adoptClaimed(["w2", "w1"]);
      await settle();
      expect(w.hop.calls.map((c) => c.ids)).toEqual([["w1", "w2"]]);
    });

    it("each row needs its own gate record, and a repeat carries only the rows without one", async () => {
      await pair();
      w.gate.record(messageId("w1"));
      await pump.tick();
      expect(row(db, "w1")["message_state"]).toBe("received");
      expect(row(db, "w2")["message_state"]).toBe("attempting");
      expect(w.hop.calls).toHaveLength(1);
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      expect(w.hop.calls.slice(1).map((c) => [c.ids, c.body])).toEqual([[["w2"], "wake w2"]]);
      expect(row(db, "w2")["attempts"]).toBe(2);
    });

    it("a repeat is the same text while no row has a record", async () => {
      await pair();
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      expect(w.hop.calls.map((c) => c.body)).toEqual(["wake w1\nwake w2", "wake w1\nwake w2"]);
    });

    it("a member recorded while the head was not is settled before the attempt, and is not sent", async () => {
      wake("w1"); wake("w2"); wake("w3");
      w.gate.record(messageId("w2"));
      handOff.adoptClaimed(["w1", "w2", "w3"]);
      await settle();
      expect(w.hop.calls.map((c) => c.ids)).toEqual([["w1", "w3"]]);
      expect(row(db, "w2")["message_state"]).toBe("received");
    });

    it("a member whose gate cannot be read proves nothing, so nothing goes", async () => {
      await pair();
      w.now += ATTEMPT_BACKOFF_MS[0];
      const lookup = w.gate.lookup.bind(w.gate);
      w.gate.lookup = async (seat, id) => (id === "w2" ? { kind: "unavailable", cause: "down" } : lookup(seat, id));
      await pump.tick();
      expect(w.hop.calls).toHaveLength(1);
      expect(row(db, "w1")["message_pause_reason"]).toBe("gate_unavailable");
    });

    it("a pause gives the attempt back on every row, and a refusal is on every row", async () => {
      w.hop.result = { kind: "paused", reason: "busy" };
      await pair();
      expect([row(db, "w1")["attempts"], row(db, "w2")["attempts"]]).toEqual([0, 0]);
      expect([row(db, "w1")["message_pause_reason"], row(db, "w2")["message_pause_reason"]]).toEqual(["busy", "busy"]);
      w.hop.result = { kind: "refused", reason: "no" };
      w.now += PUMP_PAUSE_RECHECK_MS;
      await pump.tick();
      expect([row(db, "w1")["message_last_refusal"], row(db, "w2")["message_last_refusal"]]).toEqual(["no", "no"]);
    });

    it("rows handed over apart go apart, and one row is no group, even at a second forward", async () => {
      wake("w1"); wake("w2");
      handOff.adoptClaimed(["w1"]);
      handOff.adoptClaimed(["w2"]);
      await settle();
      w.gate.record(messageId("w1"));
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids)).toEqual([["w1"], ["w2"]]);
      db.prepare("UPDATE outbox_entries SET message_group = 'stale', message_state = NULL, attempts = 0, delivery_state = 'pending' WHERE outbox_id = 'w2'").run();
      handOff.adoptClaimed(["w2"]);
      expect(row(db, "w2")["message_group"]).toBeNull();
    });

    it("a row that left for another seat is not in the group's text", async () => {
      await pair();
      db.prepare("UPDATE outbox_entries SET destination_session = 'other@r' WHERE outbox_id = 'w2'").run();
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      expect(must(w.hop.calls[1]).ids).toEqual(["w1"]);
    });

    it("a claim is every row's or none's: a row another pass took leaves the rest unclaimed", async () => {
      wake("w1"); wake("w2");
      handOff.adoptClaimed(["w1", "w2"]);
      const rows = store.groupOf(must(store.headOf(SEAT)));
      expect(rows).toHaveLength(2);
      await settle();
      expect(store.claimAttempts([{ ...must(rows[0]), attempts: 1 }, must(rows[1])], T0 + MIN)).toBeNull();
      expect([row(db, "w1")["attempts"], row(db, "w2")["attempts"]]).toEqual([1, 1]);
    });

    it("rows bound to different occupants are not one text", async () => {
      await pair();
      db.prepare("UPDATE outbox_entries SET occupant_generation = 'g2' WHERE outbox_id = 'w2'").run();
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      expect(must(w.hop.calls[1]).ids).toEqual(["w1"]);
    });

    it("every row of a group sent to a previous occupant carries the label", async () => {
      await pair();
      db.prepare("UPDATE outbox_entries SET message_previous_occupant = 'g0'").run();
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      expect(must(w.hop.calls[1]).body).toBe(`${PREVIOUS_OCCUPANT_LABEL} wake w1\n${PREVIOUS_OCCUPANT_LABEL} wake w2`);
    });

    it("after a repeat, the tidy sees the text the seat was sent, whole", async () => {
      const tidied: SeatMessage[] = [];
      w.hop.afterReceived = (m) => { tidied.push(m); return Promise.resolve(); };
      await pair();
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      w.gate.record(messageId("w1"));
      w.gate.record(messageId("w2"));
      await pump.tick();
      expect(must(tidied[0]).ids).toEqual(["w1", "w2"]);
      expect(must(tidied[0]).body).toBe("wake w1\nwake w2");
    });
  });

  describe("the content lane's hold (N4: lane 2 waits while a seat's startup is open)", () => {
    const inLane = (id: string, lane: 0 | 1 | 2, seat = SEAT) => store.accept({ messageClass: "content", id: messageId(id), seat, sender: "lead@r", body: id, lane }, targetNode.noLocalNode());

    it("startup, then startup, then the queued message, though the lane is empty between the two", async () => {
      const release = pump.holdContentLane(SEAT);
      inLane("c1", MESSAGE_LANES.content);
      inLane("s1", MESSAGE_LANES.startup);
      await pump.tick();
      w.gate.record(messageId("s1"));
      await pump.tick();
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["s1"]);
      expect(row(db, "c1")).toMatchObject({ attempts: 0, message_pause_reason: "lane_held" });
      expect(store.headOf(SEAT)?.pauseReason).toBe("lane_held");
      inLane("s2", MESSAGE_LANES.startup);
      await pump.tick();
      w.gate.record(messageId("s2"));
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["s1", "s2"]);
      release();
      await new Promise((r) => setImmediate(r));
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["s1", "s2", "c1"]);
      expect(row(db, "c1")["message_pause_reason"]).toBeNull();
    });

    it("holds only lane 2, and only its own seat", async () => {
      pump.holdContentLane(SEAT);
      inLane("p1", MESSAGE_LANES.compaction);
      inLane("o1", MESSAGE_LANES.content, "other@r");
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0]).sort()).toEqual(["o1", "p1"]);
    });

    it("lifts with its last holder, and a second release changes nothing", async () => {
      const first = pump.holdContentLane(SEAT);
      const second = pump.holdContentLane(SEAT);
      inLane("c1", MESSAGE_LANES.content);
      first();
      first();
      await new Promise((r) => setImmediate(r));
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      await new Promise((r) => setImmediate(r));
      second();
      await new Promise((r) => setImmediate(r));
      expect(w.hop.calls).toHaveLength(1);
    });

    it("a record still counts during the hold", async () => {
      inLane("c1", MESSAGE_LANES.content);
      await pump.tick();
      pump.holdContentLane(SEAT);
      w.gate.record(messageId("c1"));
      await pump.tick();
      expect(row(db, "c1")["message_state"]).toBe("received");
    });
  });

  describe("a message's obligation (S4 design: a closed item ends its wake, at every attempt)", () => {
    let obligations: MessageObligations;
    let reason: string | null;
    const wake = (id: string) => store.accept({ id: messageId(id), seat: SEAT, sender: "lead@r", body: id, messageClass: "nudge", auditPointer: "q-1" }, targetNode.noLocalNode());
    beforeEach(() => {
      obligations = new MessageObligations();
      reason = null;
      obligations.register("wake-", () => reason);
      pump = new MessagePump({ ...w.deps(store), obligations });
    });

    it("is read at every attempt: an item closed after the first ends the row, with no notice and no second attempt", async () => {
      wake("wake-1");
      await pump.tick();
      expect(w.hop.calls).toHaveLength(1);
      reason = "qitem closed";
      w.now += ATTEMPT_BACKOFF_MS[0];
      await pump.tick();
      expect(w.hop.calls).toHaveLength(1);
      expect(row(db, "wake-1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded", message_closed_reason: "qitem closed" });
      expect(w.returned).toEqual([]);
    });

    it("a gate record beats it: what arrived, arrived", async () => {
      wake("wake-1");
      await pump.tick();
      reason = "qitem closed";
      w.gate.record(messageId("wake-1"));
      await pump.tick();
      expect(row(db, "wake-1")["message_state"]).toBe("received");
    });

    it("ends a row before its seat's fate does: nobody is told about a wake nobody wants", async () => {
      wake("wake-1");
      reason = "qitem closed";
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      await pump.tick();
      expect(w.returned).toEqual([]);
      expect(row(db, "wake-1")["ack_evidence"]).toBe("superseded");
    });

    it("the check sees the row: attempts, occupant and audit pointer", async () => {
      const seen: unknown[] = [];
      obligations.register("job-", (m) => { seen.push([m.id, m.messageClass, m.attempts, m.occupantGeneration, m.auditPointer]); return null; });
      store.accept({ messageClass: "content", id: messageId("job-1"), seat: SEAT, sender: "lead@r", body: "x", occupantGeneration: "g1", auditPointer: "j1" }, targetNode.noLocalNode());
      w.fates.set(SEAT, { kind: "live", occupantGeneration: "g1" });
      await pump.tick();
      expect(seen).toEqual([["job-1", "content", 0, "g1", "j1"]]);
    });

    it("a member nobody wants leaves the group's text", async () => {
      obligations.register("job-", (m) => (m.id === "job-2" ? "stale" : null));
      for (const id of ["job-1", "job-2"]) new OutboxHandler(db).record({ messageClass: "content", outboxId: id, senderSession: "lead@r", destinationSession: SEAT, body: id }, targetNode.noLocalNode());
      new PumpHandOff(store, pump, w.deps(store).ports).adoptClaimed(["job-1", "job-2"]);
      await new Promise((r) => setImmediate(r));
      expect(w.hop.calls.map((c) => c.ids)).toEqual([["job-1"]]);
      expect(row(db, "job-2")["ack_evidence"]).toBe("superseded");
    });

    it("no check for the id, or a check that throws, leaves the message wanted", async () => {
      accept("other");
      await pump.tick();
      expect(w.hop.calls).toHaveLength(1);
      obligations.register("boom-", () => { throw new Error("read failed"); });
      store.accept({ messageClass: "content", id: messageId("boom-1"), seat: "b@r", sender: "lead@r", body: "x" }, targetNode.noLocalNode());
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toContain("boom-1");
    });

    it("a prefix has one owner", () => {
      expect(() => { obligations.register("wake-", () => null); }).toThrow(/already/);
    });
  });

  describe("class and lane", () => {
    it("lifecycle text with no lane named goes in the startup lane, in the store as in the ledger", () => {
      store.accept({ id: messageId("l1"), seat: SEAT, sender: "lead@r", body: "x", messageClass: "lifecycle" }, targetNode.noLocalNode());
      composeMessageLedger(db, new OutboxHandler(db)).accept({ id: "l2", seat: SEAT, sender: "lead@r", body: "x", identityProvenance: "t", messageClass: "lifecycle" }, targetNode.noLocalNode());
      expect([row(db, "l1")["lane"], row(db, "l2")["lane"]]).toEqual([MESSAGE_LANES.startup, MESSAGE_LANES.startup]);
    });

    it("a lane named wins, and a nudge stays with content", () => {
      store.accept({ id: messageId("l1"), seat: SEAT, sender: "lead@r", body: "x", messageClass: "lifecycle", lane: MESSAGE_LANES.compaction }, targetNode.noLocalNode());
      store.accept({ id: messageId("n1"), seat: SEAT, sender: "lead@r", body: "x", messageClass: "nudge" }, targetNode.noLocalNode());
      expect([row(db, "l1")["lane"], row(db, "n1")["lane"]]).toEqual([MESSAGE_LANES.compaction, MESSAGE_LANES.content]);
    });
  });

  describe("the hand-off is the consumers' whole seam", () => {
    it("takes the row, waits for it, ends it, and holds the lane", async () => {
      const handOff: MessageHandOff = new PumpHandOff(store, pump, w.deps(store).ports);
      const accepted = handOff.accept({ messageClass: "content", id: messageId("m1"), seat: SEAT, sender: "lead@r", body: "x" });
      await new Promise((r) => setImmediate(r));
      expect(accepted).toEqual({ kind: "accepted", id: "m1" });
      expect(await handOff.awaitReceived(messageId("m1"), 0)).toBe("open");
      const release = handOff.holdContentLane(SEAT);
      handOff.accept({ messageClass: "content", id: messageId("m2"), seat: "two@r", sender: "lead@r", body: "x" });
      expect(handOff.cancel(messageId("m1"), "unwound")).toBe(true);
      expect(await handOff.awaitReceived(messageId("m1"), 0)).toBe("undeliverable");
      await new Promise((r) => setImmediate(r));
      accept("m3");
      await pump.tick();
      expect(row(db, "m3")["attempts"]).toBe(0);
      release();
      await new Promise((r) => setImmediate(r));
      expect(row(db, "m3")["attempts"]).toBe(1);
    });
  });

  describe("the pump's API (S4 design)", () => {
    it("accept returns the id, commits before any attempt, and attempts at once", async () => {
      const accepted = pump.accept({ messageClass: "content", id: messageId("m1"), seat: SEAT, sender: "lead@r", body: "x" });
      expect(accepted).toEqual({ id: "m1", supersession: null });
      expect(row(db, "m1")["message_state"]).not.toBeNull();
      await new Promise((r) => setImmediate(r));
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m1"]);
    });

    it("accept can name a first attempt later than now, kept across a restart", async () => {
      pump.accept({ messageClass: "content", id: messageId("m1"), seat: SEAT, sender: "lead@r", body: "x", firstAttemptAtMs: T0 + 20_000 });
      await new MessagePump(w.deps(store)).tick();
      expect(w.hop.calls).toEqual([]);
      w.now += 20_000;
      await new MessagePump(w.deps(store)).tick();
      expect(w.hop.calls).toHaveLength(1);
    });

    it("awaitReceived says received once the gate records, open at its deadline, and unknown for no message", async () => {
      accept("m1");
      await pump.tick();
      expect(await pump.awaitReceived(messageId("m1"), 0)).toBe("open");
      expect(await pump.awaitReceived(messageId("nope"), 0)).toBe("unknown");
      const waiter = pump.awaitReceived(messageId("m1"), 60 * MIN);
      w.gate.record(messageId("m1"));
      await pump.tick();
      expect(await waiter).toBe("received");
    });

    it("awaitReceived ends on undeliverable", async () => {
      accept("m1");
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      await pump.tick();
      expect(await pump.awaitReceived(messageId("m1"), 60 * MIN)).toBe("undeliverable");
    });

    it("cancel ends an open row with no notice, and a late record changes nothing", async () => {
      accept("m1");
      await pump.tick();
      expect(pump.cancel(messageId("m1"), "handover unwound")).toBe(true);
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", delivery_state: "failed", ack_evidence: "superseded", message_closed_reason: "handover unwound" });
      expect(w.returned).toEqual([]);
      w.gate.record(messageId("m1"));
      w.now += 60 * MIN;
      await pump.tick();
      expect(row(db, "m1")["message_state"]).toBe("undeliverable");
      expect(w.hop.calls).toHaveLength(1);
      expect(pump.cancel(messageId("m1"), "again")).toBe(false);
    });

    it("never carries a command: /compact stays with the enforcer", () => {
      expect(() => accept2({ messageClass: "command" })).toThrow(/stays with its owner/);
      expect(store.seatsWithOpenMessages()).toEqual([]);
    });
    const accept2 = (extra: { messageClass: "command" }) => store.accept({ id: messageId("cmd"), seat: SEAT, sender: "lead@r", body: "/compact", ...extra }, targetNode.noLocalNode());

    it("a lifecycle message waits when the seat's occupant cannot be read: it never guesses it is the same one", async () => {
      accept("m1", SEAT, { occupantGeneration: "g1" });
      w.fates.set(SEAT, { kind: "live", occupantGeneration: null });
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      expect(row(db, "m1")["message_state"]).toBe("accepted");
    });
  });

  describe("one driver per row", () => {
    it("a wake row the pump owns is not in the boot drain's list; a legacy one still is", () => {
      const outbox = new OutboxHandler(db);
      outbox.record({ messageClass: "content", outboxId: "wake-intent-legacy", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-legacy"), senderSession: "a@r", destinationSession: SEAT, body: "x" }, targetNode.noLocalNode());
      accept("wake-intent-pumped");
      expect(outbox.listPending("wake-intent-").map((e) => e.outboxId)).toEqual(["wake-intent-legacy"]);
    });
  });

  describe("a record reconcile cleared (M5)", () => {
    const received = async (id: string) => {
      accept(id);
      await pump.tick();
      w.gate.record(messageId(id), store.nonceOf(messageId(id)));
      await pump.tick();
      expect(row(db, id)["message_state"]).toBe("received");
    };

    it("opens the row again under its id, nonce and body, in the seat's order, and the pump resends it", async () => {
      await received("m1");
      const nonce = must(store.nonceOf(messageId("m1")));
      accept("m2");
      await pump.tick();
      w.gate.seen.delete("m1");
      expect(store.reopenCleared(messageId("m1"), nonce)).toBe(true);
      expect(row(db, "m1")).toMatchObject({ message_state: "attempting", delivery_state: "pending", delivered_at: null, gate_recorded_at: null, ack_evidence: null, body: "body of m1", native_nonce: nonce });
      w.hop.calls.length = 0;
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m1"]);
    });

    it("the same goes for a row the old ack path delivered", () => {
      const outbox = new OutboxHandler(db);
      outbox.record({ messageClass: "content", outboxId: "n1", senderSession: "a@r", destinationSession: SEAT, body: "x" }, targetNode.noLocalNode());
      outbox.claimNative("n1", "a".repeat(32), "1970-01-01T00:00:00.000Z", null, must(outbox.claimDelivery(["n1"], "wake")));
      outbox.ackNative("n1", "a".repeat(32), SEAT);
      expect(store.reopenCleared(messageId("n1"), "a".repeat(32))).toBe(true);
      expect(row(db, "n1")).toMatchObject({ message_state: "attempting", delivery_state: "pending" });
    });

    it("a clear under another nonce opens nothing: it was a forged record", async () => {
      await received("m1");
      expect(store.reopenCleared(messageId("m1"), "f".repeat(32))).toBe(false);
      expect(row(db, "m1")["message_state"]).toBe("received");
    });

    it("a row that never arrived has nothing to open", () => {
      accept("m1");
      expect(store.reopenCleared(messageId("m1"), "f".repeat(32))).toBe(false);
    });
  });

  describe("a hop's tidying after the record", () => {
    it("runs when more than one attempt went out, and a failure in it changes nothing", async () => {
      const tidied: string[] = [];
      const hop: LastHop = { attempt: () => Promise.resolve({ kind: "sent" }), afterReceived: (m) => { tidied.push(m.ids[0]); return Promise.reject(new Error("no")); } };
      pump = new MessagePump({ ...w.deps(store), ports: { gateFor: () => w.gate, hopFor: () => hop } });
      accept("m1");
      await pump.tick();
      w.now += 2 * MIN;
      await pump.tick();
      w.gate.record(messageId("m1"), store.nonceOf(messageId("m1")));
      await pump.tick();
      expect(tidied).toEqual(["m1"]);
      expect(row(db, "m1")["message_state"]).toBe("received");
    });

    it("a tidying failure does not hold up the seat: the next message goes in the same pass", async () => {
      const sent: string[] = [];
      const hop: LastHop = { attempt: (m) => { sent.push(m.ids[0]); return Promise.resolve({ kind: "sent" }); }, afterReceived: () => Promise.reject(new Error("no")) };
      pump = new MessagePump({ ...w.deps(store), ports: { gateFor: () => w.gate, hopFor: () => hop } });
      accept("m1");
      await pump.tick();
      w.now += 2 * MIN;
      await pump.tick();
      accept("m2");
      w.gate.record(messageId("m1"), store.nonceOf(messageId("m1")));
      await pump.tick();
      expect(sent).toEqual(["m1", "m1", "m2"]);
    });

    it("does not run after one attempt: no repeat can be sitting anywhere", async () => {
      const tidied: string[] = [];
      const hop: LastHop = { attempt: () => Promise.resolve({ kind: "sent" }), afterReceived: (m) => { tidied.push(m.ids[0]); return Promise.resolve(); } };
      pump = new MessagePump({ ...w.deps(store), ports: { gateFor: () => w.gate, hopFor: () => hop } });
      accept("m1");
      await pump.tick();
      w.gate.record(messageId("m1"), store.nonceOf(messageId("m1")));
      await pump.tick();
      expect(tidied).toEqual([]);
    });
  });

  describe("pauses are reasons on attempting, not states", () => {
    for (const reason of ["busy", "blocked", "guard_held", "seat_stopped"] as const) {
      it(`${reason}: the row stays attempting with the reason, spends no backoff, and is back after the recheck`, async () => {
        accept("m1");
        w.hop.result = { kind: "paused", reason };
        await pump.tick();
        expect(row(db, "m1")).toMatchObject({ message_state: "attempting", message_pause_reason: reason, attempts: 0, delivery_state: "pending" });
        w.now += PUMP_PAUSE_RECHECK_MS - 1;
        await pump.tick();
        expect(w.hop.calls).toHaveLength(1);
        w.now += 1;
        w.hop.result = { kind: "sent" };
        await pump.tick();
        expect(w.hop.calls).toHaveLength(2);
        expect(row(db, "m1")).toMatchObject({ message_state: "attempting", message_pause_reason: null, attempts: 1, next_attempt_at: new Date(w.now + 2 * MIN).toISOString() });
      });
    }

    it("a gate that cannot be read proves nothing: no attempt, and the reason shows", async () => {
      accept("m1");
      w.gate.answer = { kind: "unavailable", cause: "seat down" };
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      expect(row(db, "m1")).toMatchObject({ message_state: "attempting", message_pause_reason: "gate_unavailable", attempts: 0 });
    });

    it("a gate read that throws is the same as one that cannot be read", async () => {
      accept("m1");
      w.gate.answer = "throw";
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      expect(row(db, "m1")).toMatchObject({ message_pause_reason: "gate_unavailable", message_state: "attempting" });
    });

    it("a refused or thrown hop stays attempting and retries on the backoff: no state needs a person", async () => {
      accept("m1");
      w.hop.result = { kind: "refused", reason: "core refused" };
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "attempting", attempts: 1, message_last_refusal: "core refused", delivery_state: "pending" });
      w.now += 2 * MIN;
      w.hop.result = "throw";
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "attempting", attempts: 2 });
      expect(String(row(db, "m1")["message_last_refusal"])).toContain("hop blew up");
      w.now += 5 * MIN;
      w.hop.result = { kind: "sent" };
      await pump.tick();
      expect(row(db, "m1")["message_last_refusal"]).toBeNull();
    });

    it("a long_no_socket pause writes why the socket refused it; a later pause with no socket answer leaves that alone (workspaces-7w59 b)", async () => {
      accept("m1");
      w.hop.result = { kind: "paused", reason: "long_no_socket", socketRefusal: "claude_pid_dead" };
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_pause_reason: "long_no_socket", message_last_refusal: "claude_pid_dead" });
      w.now += 5 * MIN;
      w.hop.result = { kind: "paused", reason: "busy" };
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_pause_reason: "busy", message_last_refusal: "claude_pid_dead" });
    });
  });

  describe("driven by the database", () => {
    it("a new pump on the same database keeps the schedule a crashed one committed before its attempt", async () => {
      const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "pump-"));
      try {
        const path = join(dir, "d.sqlite");
        const a = createDb(path);
        migrate(a, ALL_MIGRATIONS);
        const first = new MessageStore(a);
        first.accept({ messageClass: "content", id: messageId("m1"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
        const hung = new StubHop();
        hung.result = new Promise<LastHopResult>(() => undefined);  // the crash: this attempt never reports back
        void new MessagePump({ ...w.deps(first), ports: { gateFor: () => w.gate, hopFor: () => hung } }).tick();
        await new Promise((r) => setImmediate(r));
        expect(hung.calls).toHaveLength(1);
        a.close();

        const b = createDb(path);
        const second = new MessageStore(b);
        const restarted = new MessagePump(w.deps(second));
        await restarted.tick();
        expect(w.hop.calls).toEqual([]);  // the row's own time, not an in-memory one, says when
        expect(row(b, "m1")).toMatchObject({ message_state: "attempting", attempts: 1, next_attempt_at: new Date(T0 + 2 * MIN).toISOString() });
        w.now += 2 * MIN;
        await restarted.tick();
        expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m1"]);
        expect(row(b, "m1")["attempts"]).toBe(2);
        b.close();
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it("a gate record that arrived while the daemon was down settles the row with no attempt", async () => {
      accept("m1");
      await pump.tick();
      w.gate.record(messageId("m1"));
      w.now += 60 * MIN;
      await new MessagePump(w.deps(store)).tick();
      expect(row(db, "m1")["message_state"]).toBe("received");
      expect(w.hop.calls).toHaveLength(1);
    });

    it("start ticks at once and stop ends the timer", async () => {
      accept("m1");
      pump = new MessagePump({ ...w.deps(store), timing: { tickMs: 3_600_000 } });
      pump.start();  // no timer fires in this test: only the pass at start can have attempted
      await new Promise((r) => setTimeout(r, 30));
      pump.stop();
      expect(w.hop.calls).toHaveLength(1);
    });

    it("a daemon that closed its database stops the pump, with no noise after", async () => {
      const lines: string[] = [];
      pump = new MessagePump({ ...w.deps(store), log: (line) => lines.push(line), timing: { tickMs: 3_600_000 } });
      pump.start();
      await new Promise((r) => setImmediate(r));
      db.close();
      await pump.tick();
      await pump.tick();
      expect(lines).toEqual([]);
      db = createDb(); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db);
    });

    it("the timer keeps it going, and stop ends the timer and any pass", async () => {
      accept("m1");
      pump = new MessagePump({ ...w.deps(store), timing: { tickMs: 5 } });
      pump.start();
      await new Promise((r) => setTimeout(r, 30));
      w.gate.record(messageId("m1"));
      await new Promise((r) => setTimeout(r, 30));
      expect(row(db, "m1")["message_state"]).toBe("received");
      pump.stop();
      accept("m2");
      await new Promise((r) => setTimeout(r, 30));
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m1"]);
      expect(row(db, "m2")["message_state"]).toBe("accepted");
    });
  });

  describe("held messages (decision 4)", () => {
    it("stay held while the guard is on, and rejoin ahead of anything newer when it lifts", async () => {
      hold("h1");
      accept("m2");
      await pump.tick();
      expect(row(db, "h1")).toMatchObject({ delivery_state: "retained", message_state: null });
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m2"]);
      w.gate.record(messageId("m2"));
      accept("m3");

      w.holds.set("n1", "lifted");
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m2", "h1"]);
      expect(must(w.hop.calls[1]).body).toBe("held h1");
      expect(row(db, "h1")).toMatchObject({ delivery_state: "retained", message_state: "attempting" });
      expect(row(db, "m3")["attempts"]).toBe(0);

      w.gate.record(messageId("h1"));
      await pump.tick();
      expect(row(db, "h1")).toMatchObject({ delivery_state: "delivered", message_state: "received" });
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["m2", "h1", "m3"]);
    });

    it("a row the send path left attempting when the guard held it is still the guard's", async () => {
      hold("h1");
      db.prepare("UPDATE outbox_entries SET message_state = 'attempting', attempts = 1 WHERE outbox_id = 'h1'").run();
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      w.holds.set("n1", "lifted");
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["h1"]);
    });

    it("go to the new occupant when the occupant changed, labelled at every attempt, the stored body untouched", async () => {
      hold("h1");
      w.holds.set("n1", "occupant_changed");
      await pump.tick();
      w.now += 2 * MIN;
      await pump.tick();
      const text = `${PREVIOUS_OCCUPANT_LABEL} held h1`;
      expect(w.hop.calls.map((c) => c.body)).toEqual([text, text]);
      expect(row(db, "h1")).toMatchObject({ body: "held h1", message_state: "attempting", message_previous_occupant: "g1" });
      expect(w.returned).toEqual([]);
    });

    it("a held command is not a message: it stays with its owner", async () => {
      hold("h1");
      db.prepare("UPDATE outbox_entries SET class = 'command' WHERE outbox_id = 'h1'").run();
      w.holds.set("n1", "occupant_changed");
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      expect(row(db, "h1")["message_hold_released_at"]).toBeNull();
    });

    it("a held message that changed no occupant carries no label", async () => {
      hold("h1");
      w.holds.set("n1", "lifted");
      await pump.tick();
      expect(must(w.hop.calls[0]).body).toBe("held h1");
    });

    it("held lifecycle text stays bound: it goes back to its sender, never to the new occupant", async () => {
      hold("h1", "n1", SEAT, "lifecycle");
      w.holds.set("n1", "occupant_changed");
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      expect(w.returned.map((r) => r.id)).toEqual(["h1"]);
      expect(row(db, "h1")).toMatchObject({ message_state: "undeliverable", delivery_state: "failed" });
    });

    it("a held message bound to one occupant goes on labelled unless it is lifecycle text", async () => {
      hold("h1");
      db.prepare("UPDATE outbox_entries SET occupant_generation = 'g1' WHERE outbox_id = 'h1'").run();
      w.holds.set("n1", "occupant_changed");
      w.fates.set(SEAT, { kind: "live", occupantGeneration: "g2" });
      await pump.tick();
      expect(w.hop.calls.map((c) => c.body)).toEqual([`${PREVIOUS_OCCUPANT_LABEL} held h1`]);
      expect(w.returned).toEqual([]);
    });

    it("a held message on a seat gone for good does not wait for its guard: it ends", async () => {
      hold("h1");
      w.fates.set(SEAT, { kind: "gone", reason: "rig r is archived" });
      await pump.tick();
      expect(row(db, "h1")["message_state"]).toBe("undeliverable");
      expect(w.returned.map((r) => r.reason)).toEqual(["rig r is archived"]);
    });

    it("a held message on a seat with a successor moves when the guard lets go", async () => {
      hold("h1");
      w.holds.set("n1", "occupant_changed");
      w.fates.set(SEAT, { kind: "successor", seat: "dev2@r" });
      await pump.tick();
      await pump.tick();
      expect(w.hop.calls.map((c) => [c.seat, c.body])).toEqual([["dev2@r", `${PREVIOUS_OCCUPANT_LABEL} held h1`]]);
    });

    it("are not taken for a seat with no gate", async () => {
      hold("h1");
      w.ungated.add(SEAT);
      w.holds.set("n1", "lifted");
      await pump.tick();
      expect(row(db, "h1")).toMatchObject({ delivery_state: "retained", message_state: null });
    });

    it("a held message an operator retires leaves the pump and frees the head", async () => {
      hold("h1");
      accept("m2");
      w.holds.set("n1", "lifted");
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["h1"]);
      new OutboxHandler(db).retire("h1", mintNodeId("n1"), "jim", "not needed");
      w.now += 60 * MIN;
      await pump.tick();
      expect(w.hop.calls.map((c) => c.ids[0])).toEqual(["h1", "m2"]);
      expect(row(db, "h1")["delivery_state"]).toBe("retired");
    });

    it("a row with an unreadable binding still leaves the guard: its seat is on the row, and it goes labelled, since who held it is lost", async () => {
      hold("h1");
      db.prepare("UPDATE outbox_entries SET guard_binding = '{broken' WHERE outbox_id = 'h1'").run();
      await pump.tick();
      expect(row(db, "h1")["message_state"]).toBeNull();  // the seat's guard is on
      w.seatHolds.set(SEAT, "occupant_changed");
      await pump.tick();
      expect(w.hop.calls.map((c) => c.body)).toEqual([`${PREVIOUS_OCCUPANT_LABEL} held h1`]);
      expect(row(db, "h1")["message_previous_occupant"]).toBe("unknown");
    });
  });

  describe("a seat gone for good (decision 1)", () => {
    it("moves to the successor when the seat has one: same id and body, and the successor's gate settles it", async () => {
      accept("m1");
      await pump.tick();
      w.fates.set(SEAT, { kind: "successor", seat: "dev2@r" });
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ destination_session: "dev2@r", message_state: "attempting", attempts: 1, body: "body of m1" });
      await pump.tick();
      expect(w.hop.calls.map((c) => [c.ids[0], c.seat])).toEqual([["m1", SEAT], ["m1", "dev2@r"]]);
      expect(w.returned).toEqual([]);
    });

    it("otherwise goes back to the sender once, and ends undeliverable", async () => {
      accept("m1");
      w.fates.set(SEAT, { kind: "gone", reason: "rig r is archived" });
      await pump.tick();
      await pump.tick();
      expect(w.hop.calls).toEqual([]);
      expect(w.returned).toEqual([{ id: "m1", sender: "lead@r", reason: "rig r is archived" }]);
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", delivery_state: "failed", ack_evidence: "seat_gone", ack_detail: "qitem-back", message_closed_reason: "rig r is archived" });
    });

    it("drains the whole seat, not only the head", async () => {
      accept("m1");
      accept("m2");
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      await pump.tick();
      expect(w.returned.map((r) => r.id)).toEqual(["m1", "m2"]);
    });

    it("a queue that cannot take it now leaves the row open, to try again", async () => {
      accept("m1");
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      w.returnResult = "throw";
      await pump.tick();
      expect(row(db, "m1")["message_state"]).toBe("accepted");
      w.returnResult = { kind: "returned", qitemId: mintQitemId("q2") };
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", ack_detail: "q2" });
    });

    it("a sender no queue can reach ends the row, and says why", async () => {
      accept("m1");
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      w.returnResult = { kind: "no_return_path", reason: "sender rig is gone" };
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", ack_detail: null });
      expect(String(row(db, "m1")["message_closed_reason"])).toBe("archived; not returned: sender rig is gone");
    });

    it("a gate record beats the seat's end: the message arrived", async () => {
      accept("m1");
      await pump.tick();
      w.gate.record(messageId("m1"));
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      await pump.tick();
      expect(row(db, "m1")["message_state"]).toBe("received");
      expect(w.returned).toEqual([]);
    });

    it("a row the pump never took is not its to end on a gateless seat, in any fate: nothing here can know what reached it", async () => {
      new OutboxHandler(db).record({ messageClass: "content", outboxId: "m1", senderSession: "lead@r", destinationSession: SEAT, body: "x", messageState: "attempting" }, targetNode.noLocalNode());
      w.ungated.add(SEAT);
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      await pump.tick();
      expect(row(db, "m1")["message_state"]).toBe("attempting");
      expect(w.returned).toEqual([]);
    });

    it("a row the pump took ends when its seat's record is gone and no gate can be found", async () => {
      accept("m1");
      w.ungated.add(SEAT);
      w.fates.set(SEAT, { kind: "gone", reason: "archived" });
      await pump.tick();
      expect(row(db, "m1")["message_state"]).toBe("undeliverable");
      expect(w.returned.map((r) => r.id)).toEqual(["m1"]);
    });

    it("an ambiguous fate keeps the existing gated path", async () => {
      accept("m1");
      w.fates.set(SEAT, { kind: "ambiguous" });
      await pump.tick();
      expect(row(db, "m1")["message_state"]).toBe("attempting");
      expect(w.hop.calls).toHaveLength(1);
      expect(w.returned).toEqual([]);
    });

    it("a lifecycle message never reaches a successor or a new occupant", async () => {
      const lifecycle = (id: string, seat: string) => store.accept({ id: messageId(id), seat, sender: "lead@r", body: id, occupantGeneration: "g1", messageClass: "lifecycle" }, targetNode.noLocalNode());
      lifecycle("m1", SEAT);
      w.fates.set(SEAT, { kind: "successor", seat: "dev2@r" });
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", destination_session: SEAT });
      lifecycle("m2", "qa@r");
      w.fates.set("qa@r", { kind: "live", occupantGeneration: "g2" });
      await pump.tick();
      expect(row(db, "m2")["message_state"]).toBe("undeliverable");
      lifecycle("m3", "ok@r");
      w.fates.set("ok@r", { kind: "live", occupantGeneration: "g1" });
      await pump.tick();
      expect(w.hop.calls.map((c) => [c.ids[0], c.occupantGeneration])).toEqual([["m3", "g1"]]);
    });

    it("other text bound to an occupant goes on to the new one, labelled: only lifecycle text stays bound", async () => {
      accept("m1", SEAT, { occupantGeneration: "g1" });
      w.fates.set(SEAT, { kind: "live", occupantGeneration: "g2" });
      await pump.tick();
      expect(w.hop.calls.map((c) => c.body)).toEqual([`${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
      expect(row(db, "m1")).toMatchObject({ message_previous_occupant: "g1", occupant_generation: null, message_state: "attempting" });
      expect(w.returned).toEqual([]);
    });

    it("to a successor seat too, and it goes back to the sender if the seat is simply gone", async () => {
      accept("m1", SEAT, { occupantGeneration: "g1" });
      w.fates.set(SEAT, { kind: "successor", seat: "dev2@r" });
      await pump.tick();
      expect(row(db, "m1")).toMatchObject({ message_previous_occupant: "g1" });
      await pump.tick();
      accept("m2", "gone@r", { occupantGeneration: "g1" });
      w.fates.set("gone@r", { kind: "gone", reason: "archived" });
      await pump.tick();
      expect(row(db, "m2")["message_state"]).toBe("undeliverable");
      expect(w.returned.map((r) => r.id)).toEqual(["m2"]);
    });
  });
});

describe("the message store", () => {
  let db: Database.Database;
  let store: MessageStore;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db); });
  const input = { id: messageId("m1"), seat: "dev@r", sender: "lead@r", body: "x", messageClass: "content" as const };

  it("commits the row on accept, and accepting the id again is the same row", () => {
    expect(store.accept(input, targetNode.noLocalNode())).toMatchObject({ state: "accepted", attempts: 0, nextAttemptAtMs: null });
    db.prepare("UPDATE outbox_entries SET attempts = 4, message_state = 'attempting' WHERE outbox_id = 'm1'").run();
    expect(store.accept(input, targetNode.noLocalNode())).toMatchObject({ state: "attempting", attempts: 4 });
  });

  it("refuses an id that names other content or another seat, and an id already settled", () => {
    store.accept(input, targetNode.noLocalNode());
    expect(() => store.accept({ ...input, body: "y" }, targetNode.noLocalNode())).toThrow(/different content/);
    expect(() => store.accept({ ...input, seat: "qa@r" }, targetNode.noLocalNode())).toThrow(/different content/);
    new OutboxHandler(db).record({ messageClass: "content", outboxId: "old", senderSession: "lead@r", destinationSession: "dev@r", body: "x" }, targetNode.noLocalNode());
    new OutboxHandler(db).markDelivered("old");
    expect(() => store.accept({ ...input, id: messageId("old") }, targetNode.noLocalNode())).toThrow(/already delivered/);
  });

  it("adopts a row the send path wrote and has not settled", () => {
    new OutboxHandler(db).record({ messageClass: "content", outboxId: "m1", senderSession: "lead@r", destinationSession: "dev@r", body: "x" }, targetNode.noLocalNode());
    expect(store.accept(input, targetNode.noLocalNode()).state).toBe("accepted");
  });

  it("a stale claim loses: one claim per attempt, even across two pumps on one database", () => {
    store.accept(input, targetNode.noLocalNode());
    const seenByBoth = must(store.headOf("dev@r"));
    expect(store.claimAttempts([seenByBoth], 1)).not.toBeNull();
    expect(store.claimAttempts([seenByBoth], 1)).toBeNull();
  });

  it("a settled message does not reopen on a late accept", () => {
    store.accept(input, targetNode.noLocalNode());
    expect(store.recordReceived(gateRecordAt(input.id, "1970-01-01T00:00:00.000Z"), 1)).toBe(true);
    expect(() => store.accept(input, targetNode.noLocalNode())).toThrow(/already delivered/);
    expect(store.headOf("dev@r")).toBeNull();
    expect(store.recordReceived(gateRecordAt(input.id, "1970-01-01T00:00:01.000Z"), 1)).toBe(false);
  });

  it("a gate that stays unreadable never brings the backoff forward", () => {
    store.accept(input, targetNode.noLocalNode());
    const claimed = must(store.headOf("dev@r"));
    store.claimAttempts([claimed], 900_000);
    store.recordGateUnavailable(input.id, 100);
    expect(store.headOf("dev@r")).toMatchObject({ nextAttemptAtMs: 900_000, pauseReason: "gate_unavailable" });
  });

  it("the old reader still reads every state's row", () => {
    store.accept(input, targetNode.noLocalNode());
    const handler = new OutboxHandler(db);
    expect(handler.getById("m1")?.deliveryState).toBe("pending");
    store.recordReceived(gateRecordAt(input.id, "1970-01-01T00:00:00.000Z"), 1);
    expect(handler.getById("m1")).toMatchObject({ deliveryState: "delivered", ackEvidence: "gate_seen" });
    store.accept({ ...input, id: messageId("m2") }, targetNode.noLocalNode());
    store.recordUndeliverable(messageId("m2"), "gone", null, parseInstant("1970-01-01T00:00:00.000Z"));
    expect(handler.getById("m2")).toMatchObject({ deliveryState: "failed", ackEvidence: "seat_gone" });
  });
});

describe("the S4 review's pump rows", () => {
  const SEAT = "dev@r";
  const world = () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db); const w = new World();
    return { db, store, w, pump: new MessagePump(w.deps(store)) };
  };

  it("QA F4 (probe P1): rows of a long group the hop did not carry owe no backoff: the next goes at once", async () => {
    const { db, store, w, pump } = world();
    const handOff = new PumpHandOff(store, pump, w.deps(store).ports);
    for (const id of ["w1", "w2", "w3"]) new OutboxHandler(db).record({ messageClass: "content", outboxId: id, senderSession: "lead@r", destinationSession: SEAT, body: `wake ${id}`, auditPointer: `q-${id}` }, targetNode.noLocalNode());
    w.hop.result = { kind: "sent", carried: [messageId("w1")] };
    handOff.adoptClaimed(["w1", "w2", "w3"]);
    await new Promise((r) => setImmediate(r));
    expect(row(db, "w1")["attempts"]).toBe(1);
    expect(row(db, "w2")).toMatchObject({ attempts: 0, next_attempt_at: null });
    w.gate.record(messageId("w1"));
    w.hop.result = { kind: "sent", carried: [messageId("w2")] };
    await pump.tick();  // no clock move: not one minute of a backoff is owed
    expect(must(w.hop.calls.at(-1)).ids[0]).toBe("w2");
  });

  it("a group carried whole charges every row", async () => {
    const { db, store, w, pump } = world();
    const handOff = new PumpHandOff(store, pump, w.deps(store).ports);
    for (const id of ["w1", "w2"]) new OutboxHandler(db).record({ messageClass: "content", outboxId: id, senderSession: "lead@r", destinationSession: SEAT, body: `wake ${id}`, auditPointer: `q-${id}` }, targetNode.noLocalNode());
    handOff.adoptClaimed(["w1", "w2"]);
    await new Promise((r) => setImmediate(r));
    expect(row(db, "w2")["attempts"]).toBe(1);
  });

  it("QA F5 (probe P2): a part that needed a repeat is tidied before the next part, and names itself", async () => {
    const { store, w, pump } = world();
    const tidied: (number | undefined)[] = [];
    w.hop.afterReceived = (m) => { tidied.push(m.part); return Promise.resolve(); };
    store.accept({ messageClass: "content", id: messageId("L1"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    store.markParts(messageId("L1"), 3);
    await pump.tick();
    w.now += 2 * MIN; await pump.tick();
    w.gate.record(partId(messageId("L1"), 1, 3), store.nonceOf(messageId("L1")));
    w.now += 1000; await pump.tick();
    expect(tidied).toEqual([1]);
    expect(must(w.hop.calls.at(-1)).part).toBe(2);
  });

  it("a part that took one attempt needs no tidying", async () => {
    const { store, w, pump } = world();
    const tidied: unknown[] = [];
    w.hop.afterReceived = (m) => { tidied.push(m); return Promise.resolve(); };
    store.accept({ messageClass: "content", id: messageId("L1"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    store.markParts(messageId("L1"), 2);
    await pump.tick();
    w.gate.record(partId(messageId("L1"), 1, 2), store.nonceOf(messageId("L1")));
    await pump.tick();
    expect(tidied).toEqual([]);
  });

  // OF-203: `message_parts_done` read short at `received` on real Codex (3 of 4 on Sparky, 1 of 2 on the Mac) with every part in the seat's
  // rollout. It is a counter the pump moves only when it sees a part arrive and the next one is due; the part that completes the message,
  // and any parts that landed between two passes, never moved it. `received` already needs every numbered part (readParts), so the
  // requirement is that the count agrees at `received`, and stays honestly short before it.
  const partsHeld = (n: number) => {
    const c = world();
    c.store.accept({ messageClass: "content", id: messageId("L1"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    c.store.markParts(messageId("L1"), n);
    return c;
  };
  const recordParts = (w: World, store: MessageStore, upTo: number, total: number) => {
    for (let i = 1; i <= upTo; i += 1) w.gate.record(partId(messageId("L1"), i, total), store.nonceOf(messageId("L1")));
  };

  it("OF-203: a long message whose parts all landed between two passes is received with every part counted", async () => {
    const { db, store, w, pump } = partsHeld(4);
    recordParts(w, store, 4, 4);
    await pump.tick();
    expect(store.outcomeOf(messageId("L1"))).toBe("received");
    expect(row(db, "L1")).toMatchObject({ message_parts: 4, message_parts_done: 4 });
  });

  it("OF-203: the part that completes the message is counted when it arrives after the others were seen", async () => {
    const { db, store, w, pump } = partsHeld(4);
    await pump.tick();
    recordParts(w, store, 3, 4);
    w.now += 1000; await pump.tick();
    expect(row(db, "L1")).toMatchObject({ message_state: "attempting", message_parts_done: 3 });
    w.gate.record(partId(messageId("L1"), 4, 4), store.nonceOf(messageId("L1")));
    w.now += 1000; await pump.tick();
    expect(store.outcomeOf(messageId("L1"))).toBe("received");
    expect(row(db, "L1")).toMatchObject({ message_parts_done: 4 });
  });

  it("OF-203: three of four parts is not received, and the count says three", async () => {
    const { db, store, w, pump } = partsHeld(4);
    recordParts(w, store, 3, 4);
    await pump.tick();
    expect(store.outcomeOf(messageId("L1"))).not.toBe("received");
    expect(row(db, "L1")).toMatchObject({ message_state: "attempting", message_parts: 4, message_parts_done: 3 });
  });

  it("OF-203: a message that was never split keeps no count when it is received", async () => {
    const { db, store, w, pump } = world();
    store.accept({ messageClass: "content", id: messageId("S1"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    await pump.tick();
    w.gate.record(messageId("S1"), store.nonceOf(messageId("S1")));
    w.now += 1000; await pump.tick();
    expect(row(db, "S1")).toMatchObject({ message_state: "received", message_parts: null, message_parts_done: null });
  });

  it("OF-203: a message the hook cleared reopens with its count back at zero, not at the old total", async () => {
    const { db, store, w, pump } = partsHeld(2);
    await pump.tick();  // the first attempt mints the nonce the hook's record carries
    recordParts(w, store, 2, 2);
    w.now += 1000; await pump.tick();
    expect(row(db, "L1")).toMatchObject({ message_state: "received", message_parts_done: 2 });
    expect(store.reopenCleared(partId(messageId("L1"), 2, 2), must(store.nonceOf(messageId("L1"))))).toBe(true);
    expect(row(db, "L1")).toMatchObject({ message_state: "attempting", message_parts: 2, message_parts_done: 0 });
  });

  it("QA F7: a pass asked for one seat leaves every other seat to its recheck", async () => {
    const { store, w, pump } = world();
    store.accept({ messageClass: "content", id: messageId("a"), seat: "other@r", sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    w.hop.result = { kind: "paused", reason: "busy" };
    await pump.tick();
    const before = w.hop.calls.length;
    store.accept({ messageClass: "content", id: messageId("b"), seat: SEAT, sender: "lead@r", body: "y" }, targetNode.noLocalNode());
    await pump.ask(SEAT);
    await pump.ask(SEAT);
    expect(w.hop.calls.filter((c) => c.seat === "other@r")).toHaveLength(before);
    expect(w.hop.calls.filter((c) => c.seat === SEAT).length).toBeGreaterThanOrEqual(2);
  });

  it("security F3: a cancelled head clears the seat's spool; a cancel further back leaves the head's text alone", () => {
    const { store, w, pump } = world();
    const forgot: string[] = [];
    w.hop.forget = (seat) => { forgot.push(seat); };
    store.accept({ messageClass: "content", id: messageId("h"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    store.accept({ messageClass: "content", id: messageId("t"), seat: SEAT, sender: "lead@r", body: "y" }, targetNode.noLocalNode());
    expect(pump.cancel(messageId("t"), "later")).toBe(true);
    expect(forgot).toEqual([]);
    expect(pump.cancel(messageId("h"), "now")).toBe(true);
    expect(forgot).toEqual([SEAT]);
    expect(pump.cancel(messageId("h"), "again")).toBe(false);
    expect(forgot).toEqual([SEAT]);
  });

  it("workspaces-eb1z.1: a superseded head clears the seat's spool, as a cancelled one does; a superseded row further back leaves the head's text alone", () => {
    const { store, w, pump } = world();
    const forgot: string[] = [];
    w.hop.forget = (seat) => { forgot.push(seat); };
    store.accept({ messageClass: "content", id: messageId("h"), seat: SEAT, sender: "lead@r", body: "x", replaceKey: replaceKeyOf("head") }, targetNode.noLocalNode());
    store.accept({ messageClass: "content", id: messageId("t"), seat: SEAT, sender: "lead@r", body: "y", replaceKey: replaceKeyOf("tail") }, targetNode.noLocalNode());
    expect(pump.accept({ messageClass: "content", id: messageId("t2"), seat: SEAT, sender: "lead@r", body: "y2", replaceKey: replaceKeyOf("tail") }, targetNode.noLocalNode()).supersession?.superseded).toEqual(["t"]);
    expect(forgot).toEqual([]);
    expect(pump.accept({ messageClass: "content", id: messageId("h2"), seat: SEAT, sender: "lead@r", body: "x2", replaceKey: replaceKeyOf("head") }, targetNode.noLocalNode()).supersession?.superseded).toEqual(["h"]);
    expect(forgot).toEqual([SEAT]);
  });

  it("a hop that says the seat is gone ends the row and tells the sender", async () => {
    const { store, w, pump } = world();
    store.accept({ messageClass: "content", id: messageId("g"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    w.hop.result = { kind: "gone", reason: "no such seat" };
    await pump.tick();
    expect(store.outcomeOf(messageId("g"))).toBe("undeliverable");
    expect(w.returned).toEqual([{ id: "g", sender: "lead@r", reason: "no such seat" }]);
  });

  it("far_not_gated is asked again at the cap, not every recheck", async () => {
    const { store, w, pump } = world();
    store.accept({ messageClass: "content", id: messageId("n"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
    w.hop.result = { kind: "paused", reason: "far_not_gated" };
    await pump.tick();
    w.now += PUMP_PAUSE_RECHECK_MS + 1; await pump.tick();
    expect(w.hop.calls).toHaveLength(1);
    w.now += must(ATTEMPT_BACKOFF_MS.at(-1)); await pump.tick();
    expect(w.hop.calls).toHaveLength(2);
  });
});
