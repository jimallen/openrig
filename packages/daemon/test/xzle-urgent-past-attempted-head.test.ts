import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// workspaces-xzle (from m5ju S3): the pump drains a seat head first, and a routine row already attempted is the head (its text may be on
// the screen), so an urgent row behind it never reached the hop while that head waited for its gate record or its backoff. These rows drive the real pump through the
// real Codex hop: an urgent row can pass an attempted routine head without dropping or reordering the queued rows.
import { describe, it, expect, beforeEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { CodexPasteHop } from "../src/adapters/codex-paste-hop.js";
import { CodexSeatHop, PASTE_LIMIT, type HopGuard } from "../src/adapters/seat-hops.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ATTEMPT_BACKOFF_MS, MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { instantOf } from "../src/domain/time-values.js";
import type { LastHop, SeatGate, SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { messageId, type SeatMessageUrgency } from "../src/domain/seat-messaging/ports.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { HC_HELD_SEND_CAP_MS } from "../src/adapters/hc-held-sends.js";
import { TRANSPORT_MARGIN_MS } from "../src/transport-budget.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const SEAT = "build-ux@ez";
const FOOTER = "  GPT-6-Sol low · /work/ez · Run the watch\n  ? for shortcuts";
const screen = (composer: string) => `› Run the watch\n• Working (4m 12s • esc to interrupt)\n\n${composer}\n\n${FOOTER}\n`;
const EMPTY = "› Ask Codex to do anything";

describe("xzle: an urgent message reaches a working Codex seat past routine rows already queued for it", () => {
  let db: Database.Database;
  let store: MessageStore;
  let typed: { text: string; ifStatus?: string }[];
  let keys: string[];
  let composer: string;
  let status: string;
  let now: number;
  let holdRoutine: (() => Promise<{ ok: true } | { ok: false; code: string; message: string }>) | undefined;
  let holdUrgent: (() => Promise<{ ok: true }>) | undefined;
  let unknownUrgent: (() => Promise<{ ok: false; code: string; message: string }>) | undefined;
  let gateSeen: Set<string>;
  let gateMode: "up" | "unavailable" | "absent";
  let reads: number;
  let screenOverride: string | undefined;

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const node = rigRepo.addNode(rigRepo.createRig("ez").id, mintLogicalId("build-ux"), { role: "worker", runtime: "codex" });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(SEAT)).id, "running");
    store = new MessageStore(db);
    holdRoutine = undefined; holdUrgent = undefined; unknownUrgent = undefined; gateSeen = new Set(); gateMode = "up"; reads = 0; screenOverride = undefined; typed = []; keys = []; composer = EMPTY; status = "working"; now = Date.parse("2031-03-04T10:00:00.000Z");
  });

  function pump(wrap: (hop: LastHop) => LastHop = (hop) => hop, onLookup: () => void = () => { return; }, hopAvailable: () => boolean = () => true): MessagePump {
    const client = { call: <T,>(method: string): Promise<T> => {
      if (method === "terminal.read") reads += 1;
      return Promise.resolve((method === "terminal.get"
        ? { state: "live", cols: 80, status: { state: status } }
        : { text: screenOverride ?? screen(composer) }) as T);
    } };
    const hop = new CodexPasteHop(client, {
      submitText: (_seat, text, options) => { typed.push({ text, ...(options?.ifStatus ? { ifStatus: options.ifStatus } : {}) }); return text.startsWith("r1 ") && holdRoutine ? holdRoutine() : text.startsWith("u1 ") && unknownUrgent ? unknownUrgent() : text.startsWith("u1 ") && holdUrgent ? holdUrgent() : Promise.resolve({ ok: true as const }); },
      sendKeys: (_seat, k) => { keys.push(k.join("+")); return Promise.resolve({ ok: true as const }); },
    });
    const gate: SeatGate = { version: 1, lookup: (_seat, id) => { onLookup(); return Promise.resolve(gateMode === "unavailable" ? { kind: "unavailable", cause: "gate down" } : gateSeen.has(id) ? { kind: "seen", record: gateRecordAt(id, "2031-03-04T10:00:00.000Z") } : { kind: "not_seen" }); } };
    return new MessagePump({
      store, ports: { gateFor: () => gateMode === "absent" ? null : gate, hopFor: () => hopAvailable() ? wrap(hop) : null }, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), clock: { now: () => instantOf(new Date(now)) },
      held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, log: () => { return; },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
  }
  const accept = (id: string, urgency?: SeatMessageUrgency) =>
    store.accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: "exec-cos@ez", body: `${id} body`, ...(urgency ? { urgency } : {}) }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
  /** A routine row the pump typed while the seat was at rest, which the seat's gate has not recorded (the stale hook in the report). */
  const typedEarlier = (id: string, nextAttemptAtMs: number) => { expect(store.claimAttempts([accept(id)], nextAttemptAtMs)).not.toBeNull(); };
  const typedIds = () => typed.map((t) => t.text.split(" ")[0]);
  const openIds = () => (db.prepare("SELECT outbox_id FROM outbox_entries WHERE message_state IN ('accepted','attempting') ORDER BY rowid").all() as { outbox_id: string }[]).map((r) => r.outbox_id);

  it("P1 (the report): routine head typed earlier and not yet recorded, six more routine rows, then urgent; the urgent row is typed inside the turn", async () => {
    typedEarlier("r1", now + 60_000);
    for (const id of ["r2", "r3", "r4", "r5", "r6", "r7"]) accept(id);
    accept("u1", "urgent");
    await pump().ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
    expect(typed[0]).toMatchObject({ ifStatus: "working" });
    expect(openIds()).toEqual(["r1", "r2", "r3", "r4", "r5", "r6", "r7", "u1"]);   // nothing dropped; u1 waits for its gate record
  });

  it("P2: an eligible urgent row goes before a due routine head retry", async () => {
    typedEarlier("r1", now);
    for (const id of ["r2", "r3"]) accept(id);
    accept("u1", "urgent");
    await pump().ask(SEAT);
    expect(typedIds()).toEqual(["u1", "r1"]);
    expect(keys).toEqual([]);
  });

  it("P3: the urgent row never goes over text in the composer: a staged routine copy there holds it as a draft, and nothing is typed", async () => {
    typedEarlier("r1", now);
    accept("u1", "urgent");
    composer = "› r1 body";
    await pump().ask(SEAT);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
  });

  it("F1: an eligible urgent message is attempted before a pending routine retry", async () => {
    typedEarlier("r1", now); accept("u1", "urgent");
    let release!: () => void; let entered!: () => void;
    const blocked: Promise<{ ok: true }> = new Promise((resolve) => { release = () => { resolve({ ok: true }); }; });
    const inSend: Promise<void> = new Promise((resolve) => { entered = resolve; });
    holdRoutine = () => { entered(); return blocked; };
    const run = pump().ask(SEAT);
    await Promise.race([inSend, run]);
    const beforeRelease = typedIds();
    release(); await run;
    expect(beforeRelease).toEqual(["u1", "r1"]);
  });

  it("F1 control: a routine retry never overlaps a pending urgent input", async () => {
    typedEarlier("r1", now); accept("u1", "urgent");
    let release!: () => void; let entered!: () => void;
    const blocked: Promise<{ ok: true }> = new Promise((resolve) => { release = () => { resolve({ ok: true }); }; });
    const inSend: Promise<void> = new Promise((resolve) => { entered = resolve; });
    holdUrgent = () => { entered(); return blocked; };
    const run = pump().ask(SEAT);
    await inSend;
    const beforeRelease = typedIds();
    release(); await run;
    expect(beforeRelease).toEqual(["u1"]);
    expect(typedIds()).toEqual(["u1", "r1"]);
  });

  it.each([[false, "unavailable"], [true, "unavailable"], [false, "absent"], [true, "absent"]] as const)("F3: unknown urgent expires through %s routine head and %s gate", async (routineHead, outage) => {
    if (routineHead) typedEarlier("r1", now);
    accept("u1", "urgent");
    unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "held" });
    const p = pump();
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
    gateMode = outage;
    now += HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS - 1;
    await p.ask(SEAT);
    expect(new OutboxHandler(db).getById("u1")?.deliveryState).not.toBe("indeterminate");
    expect(typedIds()).toEqual(["u1"]);
    now += 1;
    await p.ask(SEAT);
    expect(new OutboxHandler(db).getById("u1")).toMatchObject({ deliveryState: "indeterminate", ackDetail: `outcome unknown after ${String(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS)}ms`, deliveredAt: null });
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
    expect(keys).toEqual([]);
  });

  it.each([false, true])("F3: an available receipt wins at expiry with routine head %s", async (routineHead) => {
    if (routineHead) typedEarlier("r1", now);
    accept("u1", "urgent");
    unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "held" });
    const p = pump();
    await p.ask(SEAT);
    gateSeen.add("u1");
    now += HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS;
    await p.ask(SEAT);
    expect(new OutboxHandler(db).getById("u1")?.deliveryState).toBe("delivered");
    expect(typedIds().filter((id) => id === "u1")).toEqual(["u1"]);
  });

  it("F2: no routine retry while an urgent send outcome is unknown and held", async () => {
    typedEarlier("r1", now); accept("u1", "urgent");
    unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
    const p = pump();
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
    gateSeen.add("u1");
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1", "r1"]);
  });

  it.each([["empty", false], ["draft", false], ["unreadable", false], ["blocked", false], ["empty", true], ["draft", true]])("F2 bounded hold: %s composer is checked after expiry (released hold: %s)", async (layout, releasedHold) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2031-03-04T10:00:00.000Z"));
      now = Date.now();
      typedEarlier("r1", now); accept("u1", "urgent");
      if (releasedHold) db.prepare("UPDATE outbox_entries SET delivery_state = 'retained', message_hold_released_at = ? WHERE outbox_id = 'u1'").run(new Date(now).toISOString());
      unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
      let p = pump();
      await p.ask(SEAT);
      p = pump(); // A fresh pump must retain the deadline from the row.
      vi.advanceTimersByTime(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS - 1);
      now = Date.now();
      await p.ask(SEAT);
      expect(typedIds()).toEqual(["u1"]);
      composer = layout === "draft" ? "› private draft" : EMPTY;
      if (layout === "unreadable") screenOverride = "Welcome to Codex\n";
      if (layout === "blocked") status = "blocked";
      const readsBeforeExpiry = reads;
      vi.advanceTimersByTime(1);
      now = Date.now();
      await p.ask(SEAT);
      expect(typedIds()).toEqual(layout === "empty" ? ["u1", "r1"] : ["u1"]);
      expect(reads).toBeGreaterThan(readsBeforeExpiry);
      const row = db.prepare("SELECT delivery_state AS state, ack_detail AS detail FROM outbox_entries WHERE outbox_id = 'u1'").get() as { state: string; detail: string | null };
      expect(row).toEqual({ state: "indeterminate", detail: `outcome unknown after ${String(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS)}ms` });
      expect(new OutboxHandler(db).listForSender("exec-cos@ez").find((entry) => entry.outboxId === "u1")).toMatchObject({ deliveryState: "indeterminate", ackDetail: row.detail, deliveredAt: null });
      expect(() => accept("u1", "urgent")).toThrow(/delivery_already_attempted|already indeterminate/);
      if (layout !== "empty") {
        const routine = db.prepare("SELECT message_pause_reason AS reason FROM outbox_entries WHERE outbox_id = 'r1'").get() as { reason: string | null };
        expect(routine.reason).toBe(layout === "unreadable" ? "screen_unreadable" : layout);
      }
      if (layout === "empty") {
        gateSeen.add("r1");
        await p.ask(SEAT);
        expect(typedIds()).toEqual(["u1", "r1"]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([["legacy", "delivery_outcome_unknown"], ["missing deadline", "delivery_outcome_unknown:bounded"]])("F2 %s: an old or missing deadline cannot shorten the held-send bound", async (kind, reason) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2031-03-04T10:00:00.000Z"));
      now = Date.now();
      typedEarlier("r1", now); accept("u1", "urgent");
      unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
      const p = pump();
      await p.ask(SEAT);
      db.prepare("UPDATE outbox_entries SET message_last_refusal = ?, next_attempt_at = ? WHERE outbox_id = 'u1'").run(reason, kind === "legacy" ? new Date(now).toISOString() : null);
      await p.ask(SEAT);
      vi.advanceTimersByTime(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS - 1);
      now = Date.now();
      await p.ask(SEAT);
      expect(typedIds()).toEqual(["u1"]);
      vi.advanceTimersByTime(1);
      now = Date.now();
      await p.ask(SEAT);
      expect(typedIds()).toEqual(["u1", "r1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("F2: losing the no-spool path still expires the urgent row and reads the Codex composer", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2031-03-04T10:00:00.000Z"));
      now = Date.now();
      typedEarlier("r1", now); accept("u1", "urgent");
      unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
      let noSpool = true;
      const p = pump((hop) => ({ goesWithoutSpool: () => noSpool, attempt: (m, custody) => hop.attempt(m, custody) }));
      await p.ask(SEAT);
      noSpool = false;
      const beforeExpiry = reads;
      vi.advanceTimersByTime(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS);
      now = Date.now();
      await p.ask(SEAT);
      expect(typedIds()).toEqual(["u1", "r1"]);
      expect(reads).toBeGreaterThan(beforeExpiry);
      expect(new OutboxHandler(db).getById("u1")?.deliveryState).toBe("indeterminate");
    } finally {
      vi.useRealTimers();
    }
  });

  it("F2: an unknown urgent head expires after losing the no-spool path", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2031-03-04T10:00:00.000Z"));
      now = Date.now();
      accept("u1", "urgent");
      unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
      let noSpool = true;
      const p = pump((hop) => ({ goesWithoutSpool: () => noSpool, attempt: (m, custody) => hop.attempt(m, custody) }));
      await p.ask(SEAT);
      noSpool = false;
      vi.advanceTimersByTime(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS);
      now = Date.now();
      await p.ask(SEAT);
      expect(typedIds()).toEqual(["u1"]);
      expect(new OutboxHandler(db).getById("u1")?.deliveryState).toBe("indeterminate");
    } finally {
      vi.useRealTimers();
    }
  });

  it("F2: after a runtime replacement the new hop guard handles the routine retry at expiry", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2031-03-04T10:00:00.000Z"));
      now = Date.now();
      typedEarlier("r1", now); accept("u1", "urgent");
      unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
      let replaced = false;
      const guarded: string[] = [];
      const p = pump((hop) => ({
        get goesWithoutSpool() { return replaced ? undefined : () => true; },
        attempt: (m, custody) => {
          if (!replaced) return hop.attempt(m, custody);
          guarded.push(m.body);
          return Promise.resolve({ kind: "sent" });
        },
      }));
      await p.ask(SEAT);
      replaced = true;
      vi.advanceTimersByTime(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS);
      now = Date.now();
      await p.ask(SEAT);
      expect(new OutboxHandler(db).getById("u1")?.deliveryState).toBe("indeterminate");
      expect(guarded).toEqual(["r1 body"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("F2: an absent hop at expiry sends nothing until a hop becomes available", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2031-03-04T10:00:00.000Z"));
      now = Date.now();
      typedEarlier("r1", now); accept("u1", "urgent");
      unknownUrgent = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
      let available = true;
      const p = pump((hop) => hop, () => { return; }, () => available);
      await p.ask(SEAT);
      available = false;
      vi.advanceTimersByTime(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS);
      now = Date.now();
      await p.ask(SEAT);
      expect(new OutboxHandler(db).getById("u1")?.deliveryState).toBe("indeterminate");
      expect(typedIds()).toEqual(["u1"]);
      available = true;
      await p.ask(SEAT);
      expect(typedIds()).toEqual(["u1", "r1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("F2 base parity: a routine unknown retains the existing urgent bypass", async () => {
    accept("r1");
    holdRoutine = () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "connection still held" });
    const p = pump();
    await p.ask(SEAT);
    accept("u1", "urgent");
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["r1", "u1"]);
    gateSeen.add("r1");
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["r1", "u1"]);
  });

  it.each(["routine", "non-Codex hop", "spooled hop"])("F2 base parity: an unknown %s head retries on normal backoff", async (kind) => {
    const routine = kind === "routine";
    accept(routine ? "r1" : "u1", routine ? undefined : "urgent");
    const unknown = () => Promise.resolve({ ok: false as const, code: "delivery_outcome_unknown", message: "unknown" });
    if (routine) holdRoutine = unknown;
    else unknownUrgent = unknown;
    const p = pump((hop) => kind === "non-Codex hop"
      ? { attempt: (m, custody) => hop.attempt(m, custody) }
      : kind === "spooled hop" ? { goesWithoutSpool: () => false, attempt: (m, custody) => hop.attempt(m, custody) } : hop);
    await p.ask(SEAT);
    holdRoutine = undefined; holdUrgent = undefined; unknownUrgent = undefined;
    now += ATTEMPT_BACKOFF_MS[0];
    await p.ask(SEAT);
    expect(typedIds()).toEqual(routine ? ["r1", "r1"] : ["u1", "u1"]);
  });

  it("F2 control: a held input guard prevents a routine retry until the guard clears", async () => {
    typedEarlier("r1", now); accept("u1", "urgent");
    let held = true;
    const p = pump((hop) => ({
      goesWithoutSpool: () => true,
      attempt: (m, custody) => held && m.urgency === "urgent" ? Promise.resolve({ kind: "paused", reason: "guard_held" }) : hop.attempt(m, custody),
    }));
    await p.ask(SEAT);
    expect(typedIds()).toEqual([]);
    held = false;
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1", "r1"]);
  });

  it("F1 control: a routine head displaced during the urgent visit is not retried", async () => {
    typedEarlier("r1", now); accept("u1", "urgent");
    let lookups = 0;
    await pump((hop) => hop, () => {
      lookups += 1;
      if (lookups === 2) store.accept({ id: messageId("s1"), seat: SEAT, sender: "exec-cos@ez", body: "startup", lane: 0, messageClass: "lifecycle" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
    }).ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
  });

  it("P4 (control): routine rows only, seat working: only the head is retried, and the order is unchanged", async () => {
    typedEarlier("r1", now);
    accept("r2"); accept("r3");
    await pump().ask(SEAT);
    expect(typedIds()).toEqual(["r1"]);
    expect(store.headOf(SEAT)?.id).toBe("r1");
  });

  it("P5: once the attempted rows are received, the next routine row goes at rest", async () => {
    typedEarlier("r1", now);
    accept("r2"); accept("u1", "urgent");
    const p = pump();
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1", "r1"]);
    db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered' WHERE outbox_id IN ('r1', 'u1')").run();
    status = "idle"; now += 120_000;
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1", "r1", "r2"]);
  });

  it("P6: a routine head staged with its Enter lost holds the urgent row (draft), and the head itself gets Enter alone when due", async () => {
    // r1's text carries its marker line, so a staged copy of it is r1's own (decideStagedAttempt: enter_only for r1, draft for anything else).
    const marked = "r1 body\n[openrig-msg r1:n1]";
    expect(store.claimAttempts([store.accept({ messageClass: "content", id: messageId("r1"), seat: SEAT, sender: "exec-cos@ez", body: marked }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT))], now + 60_000)).not.toBeNull();
    accept("u1", "urgent");
    composer = "› r1 body\n  [openrig-msg r1:n1]";
    const p = pump();
    await p.ask(SEAT);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
    status = "idle"; now += 120_000;
    await p.ask(SEAT);
    expect(typed).toEqual([]);
    expect(keys).toEqual(["Enter"]);
    expect(store.headOf(SEAT)?.id).toBe("r1");
  });

  it("P7: a long routine head (its parts marked, so its text is in the seat's spool) holds the urgent row: nothing is typed", async () => {
    typedEarlier("r1", now + 60_000);
    store.markParts(messageId("r1"), 2);
    accept("u1", "urgent");
    await pump().ask(SEAT);
    expect(typed).toEqual([]);
    expect(store.headOf(SEAT)?.id).toBe("r1");
  });

  it("P8: a hop that does not say its text goes without the spool is never passed: nothing is typed", async () => {
    typedEarlier("r1", now + 60_000);
    accept("u1", "urgent");
    await pump((hop) => ({ attempt: (m, custody) => hop.attempt(m, custody) })).ask(SEAT);
    expect(typed).toEqual([]);
  });

  it("P10: urgent rows keep their order: an urgent head typed earlier and not recorded holds the urgent row behind it", async () => {
    expect(store.claimAttempts([accept("u0", "urgent")], now + 60_000)).not.toBeNull();
    accept("u1", "urgent");
    await pump().ask(SEAT);
    expect(typed).toEqual([]);
  });

  it("P11: an urgent row already typed past the head is not typed again past it, even once its own retry is due, while the head still waits", async () => {
    typedEarlier("r1", now + 3_600_000);
    accept("u1", "urgent");
    const p = pump();
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
    const due = Date.parse((db.prepare("SELECT next_attempt_at AS at FROM outbox_entries WHERE outbox_id = 'u1'").get() as { at: string }).at);
    expect(due).toBeLessThan(now + 3_600_000);
    now = due + 1;
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u1"]);
  });

  it("P12: no pass crosses lanes: a startup head typed earlier and not recorded holds an urgent content row", async () => {
    expect(store.claimAttempts([store.accept({ messageClass: "content", id: messageId("s1"), seat: SEAT, sender: "exec-cos@ez", body: "s1 body", lane: 0 }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT))], now + 60_000)).not.toBeNull();
    accept("u1", "urgent");
    await pump().ask(SEAT);
    expect(typed).toEqual([]);
  });

  it("P13 (verify-sec F1): an urgent row the hop refused past the head holds a later urgent row, and goes first once the head is recorded", async () => {
    typedEarlier("r1", now + 3_600_000);
    accept("u0", "urgent");
    let refuse = true;
    const p = pump((hop) => ({
      attempt: (m, custody) => {
        if (refuse && m.ids[0] === "u0") { refuse = false; return Promise.resolve({ kind: "refused" as const, reason: "probe: refused once" }); }
        return hop.attempt(m, custody);
      },
      goesWithoutSpool: (m) => hop.goesWithoutSpool?.(m) === true,
    }));
    await p.ask(SEAT);
    expect(refuse).toBe(false);
    expect(typed).toEqual([]);
    accept("u1", "urgent");
    const due = Date.parse((db.prepare("SELECT next_attempt_at AS at FROM outbox_entries WHERE outbox_id = 'u0'").get() as { at: string }).at);
    expect(due).toBeLessThan(now + 3_600_000);
    now = due + 1;
    await p.ask(SEAT);
    expect(typedIds()).toEqual([]);   // u1 never goes before u0
    expect(store.headOf(SEAT)?.id).toBe("r1");
    db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered' WHERE outbox_id = 'r1'").run();
    status = "idle";
    await p.ask(SEAT);
    expect(typedIds()).toEqual(["u0"]);
    expect(openIds()).toEqual(["u0", "u1"]);
  });

  it("P14 (verify-sec N1): a head that changes during its own stopped visit ends the pass; no urgent row goes past the new head in that pass", async () => {
    typedEarlier("r1", now + 60_000);
    typedEarlier("r2", now + 60_000);
    accept("u1", "urgent");
    let lookups = 0;
    // The first gate read is r1's visit: r1's record lands while that visit runs, so r2 is the head when the visit stops.
    const p = pump(undefined, () => {
      if (lookups++ === 0) db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered' WHERE outbox_id = 'r1'").run();
    });
    await p.ask(SEAT);
    expect(lookups).toBeGreaterThan(0);
    expect(store.headOf(SEAT)?.id).toBe("r2");
    expect(typed).toEqual([]);
  });

  describe("P9: the production Codex hop answers for a row not yet attempted (no nonce)", () => {
    const guard: HopGuard = { target: (name: string) => ({ nodeId: mintNodeId("n"), session: name, occupant: null, pane: null }), operation: (_n, fn) => fn() };
    const hop = (declared: number | null) => new CodexSeatHop({ rows: store, guard, client: { call: <T,>(): Promise<T> => Promise.reject(new Error("unused")) },
      input: { submitText: () => Promise.reject(new Error("unused")), sendKeys: () => Promise.reject(new Error("unused")) },
      spool: { declaredVersion: () => declared, spool: () => { throw new Error("unused"); }, discardSpool: () => { return; } } });
    const row = (id: string, body: string): SeatMessage => {
      store.accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: "exec-cos@ez", body, urgency: "urgent" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
      expect(store.nonceOf(messageId(id))).toBeNull();
      return { ids: [messageId(id)], seat: SEAT, body, messageClass: "content", lane: 2, urgency: "urgent" };
    };
    it("a short text goes without the spool", () => { expect(hop(2).goesWithoutSpool(row("u1", "stop now"))).toBe(true); });
    it("a text that would cross the paste limit once its marker is on does not, on a seat whose relay takes a spool", () => {
      expect(hop(2).goesWithoutSpool(row("u2", "x".repeat(PASTE_LIMIT - 40)))).toBe(false);
    });
    it("the same text on a seat whose relay takes no spool goes as it is", () => {
      expect(hop(1).goesWithoutSpool(row("u3", "x".repeat(PASTE_LIMIT - 40)))).toBe(true);
    });
  });
});
