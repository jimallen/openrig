import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// workspaces-eb1z.1: a replace key lets a sender replace its own message that has not left for the seat. Accepting the new message closes, in the
// same transaction, every earlier open message from the same sender to the same seat with the same key that has not departed and is not in an
// attempt now (the Supersession, decideSupersession in domain/seat-messaging/supersession.ts; MessageStore.accept reads the facts and closes the rows it names). These rows run over a real migrated
// database through the store's own writers wherever one exists, so each departure is the state the real pump leaves.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { messageId, type MessageId } from "../src/domain/seat-messaging/ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { replaceKeyOf, ReplaceKeyError, REPLACE_KEY_MAX_LENGTH, type ReplaceKey } from "../src/domain/seat-messaging/replace-key.js";
import { DEPARTURE_MARKERS, decideSupersession, describeNotSuperseded, supersededReason, whyNotSuperseded, type DepartureMarker, type SupersessionCandidate } from "../src/domain/seat-messaging/supersession.js";
import type { AcceptedMessage } from "../src/domain/seat-messaging/message-store.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { MessageHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const SEAT = "dev@rig";
const SENDER = "lead@rig";
const KEY = replaceKeyOf("status");
const T = 1_000_000;

interface RowView {
  message_state: string | null; delivery_state: string; superseded_by: string | null; message_closed_reason: string | null;
  retired_by: string | null; replace_key: string | null; attempts: number; ack_evidence: string | null;
}

describe("the Supersession over a real store (workspaces-eb1z.1)", () => {
  let db: Database.Database;
  let store: MessageStore;
  const row = (id: string): RowView => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as RowView;
  const accept = (id: string, opts: { key?: ReplaceKey; sender?: string; seat?: string } = {}): AcceptedMessage => {
    const seat = opts.seat ?? SEAT;
    return store.accept({ messageClass: "content", id: messageId(id), seat, sender: opts.sender ?? SENDER, body: `body of ${id}`, ...(opts.key !== undefined ? { replaceKey: opts.key } : {}) },
      targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, seat));
  };
  /** The state a busy seat leaves: the pump claimed an attempt, the hop paused, and the claim was given back. */
  const pausedOnBusy = (id: string): void => {
    expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull();
    store.recordHopPause(messageId(id), "busy", T + 5_000);
  };

  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db); });
  afterEach(() => db.close());

  it("refuses supersession when an existing attempt count is corrupt", () => {
    accept("old", { key: KEY });
    db.prepare("UPDATE outbox_entries SET attempts = ? WHERE outbox_id = 'old'").run(Buffer.from([1]));
    expect(() => accept("new", { key: KEY })).toThrow("stored_numeric_unavailable");
    expect(row("old")).toMatchObject({ message_state: "accepted", superseded_by: null });
    expect(db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE outbox_id = 'new'").get()).toEqual({ n: 0 });
  });

  it("a paused attempting row with the same key is superseded, with superseded_by and the reason", () => {
    accept("old", { key: KEY });
    pausedOnBusy("old");
    expect(row("old")).toMatchObject({ message_state: "attempting", attempts: 0 });
    const accepted = accept("new", { key: KEY });
    expect(accepted.supersession).toEqual({ key: KEY, superseded: ["old"], notSuperseded: [] });
    expect(row("old")).toMatchObject({
      message_state: "undeliverable", delivery_state: "failed", ack_evidence: "superseded", superseded_by: "new",
      message_closed_reason: "superseded by new (replace key status)", retired_by: SENDER,
    });
    expect(store.outcomeOf(messageId("old"))).toBe("undeliverable");
    expect(row("new")).toMatchObject({ message_state: "accepted", replace_key: "status", superseded_by: null });
    expect(store.headOf(SEAT)?.id).toBe("new");
  });

  it("a row the pump has not yet claimed (accepted, behind others) is superseded too", () => {
    accept("old", { key: KEY });
    expect(accept("new", { key: KEY }).supersession?.superseded).toEqual(["old"]);
    expect(row("old").superseded_by).toBe("new");
  });

  it("the superseded row is kept, never deleted", () => {
    accept("old", { key: KEY });
    accept("new", { key: KEY });
    expect(db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({ n: 2 });
  });

  it("a row claimed by claimAttempts and not paused is not superseded, and the new message is still accepted", () => {
    accept("old", { key: KEY });
    expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull();
    const accepted = accept("new", { key: KEY });
    expect(accepted.supersession).toEqual({ key: KEY, superseded: [], notSuperseded: [{ id: "old", reason: "in_attempt", markers: [] }] });
    expect(row("old")).toMatchObject({ message_state: "attempting", superseded_by: null, attempts: 1 });
    expect(row("new").message_state).toBe("accepted");
  });

  it("another sender's or another destination's row with the same key is untouched", () => {
    accept("theirs", { key: KEY, sender: "someone@rig" });
    accept("elsewhere", { key: KEY, seat: "qa@rig" });
    const accepted = accept("new", { key: KEY });
    expect(accepted.supersession).toEqual({ key: KEY, superseded: [], notSuperseded: [] });
    expect(row("theirs")).toMatchObject({ message_state: "accepted", superseded_by: null });
    expect(row("elsewhere")).toMatchObject({ message_state: "accepted", superseded_by: null });
  });

  it("a row without a key, or with another key, is untouched", () => {
    accept("plain");
    accept("other", { key: replaceKeyOf("other") });
    expect(accept("new", { key: KEY }).supersession?.superseded).toEqual([]);
    expect(row("plain").message_state).toBe("accepted");
    expect(row("other").message_state).toBe("accepted");
  });

  it("a message without a key supersedes nothing and reports nothing", () => {
    accept("old", { key: KEY });
    expect(accept("new").supersession).toBeNull();
    expect(row("old").message_state).toBe("accepted");
  });

  it("only an earlier row is superseded: an older id accepted again with the key leaves the newer message alone", () => {
    accept("older");
    accept("newer", { key: KEY });
    expect(accept("older", { key: KEY }).supersession).toEqual({ key: KEY, superseded: [], notSuperseded: [] });
    expect(row("newer")).toMatchObject({ message_state: "accepted", superseded_by: null });
  });

  it("an id accepted again with another key is a conflict, and a repeat with the same key changes nothing", () => {
    accept("old", { key: KEY });
    accept("new", { key: KEY });
    expect(accept("new", { key: KEY }).supersession).toEqual({ key: KEY, superseded: [], notSuperseded: [] });
    expect(() => accept("new", { key: replaceKeyOf("other") })).toThrow(/another replace key/);
    expect(row("new").replace_key).toBe("status");
  });

  describe("the departure census: a row whose bytes left this daemon is never superseded", () => {
    // Each marker set alone on an otherwise supersedable row (paused, attempt given back). Where the store has a writer for it, the writer sets
    // it; the rest are columns written by OutboxHandler's native-inbox and settle paths and by the relaunch carry, set here by their column.
    const DEPART: Record<DepartureMarker, (id: MessageId) => void> = {
      hop_attempted: (id) => { // a paste: no column, but the attempt that sent keeps its claim; the next try then pauses
        expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull(); store.recordSent(id);
        expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull(); store.recordHopPause(id, "busy", T + 5_000);
      },
      socket_write: (id) => { // a socket write, then a pause that gives the attempt back
        expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull(); store.recordSocketWrite(id, T); store.recordHopPause(id, "busy", T + 5_000);
      },
      gate_record: (id) => { pausedOnBusy(id); db.prepare("UPDATE outbox_entries SET gate_recorded_at = '1970-01-01T00:00:00.000Z' WHERE outbox_id = ?").run(id); },
      long_message_parts: (id) => { pausedOnBusy(id); store.markParts(id, 3); },
      native_inbox_write: (id) => { pausedOnBusy(id); db.prepare("UPDATE outbox_entries SET native_written_at = '1970-01-01T00:00:00.000Z' WHERE outbox_id = ?").run(id); },
      native_inbox_claim: (id) => { pausedOnBusy(id); db.prepare("UPDATE outbox_entries SET native_ack_prompt_id = 'p1' WHERE outbox_id = ?").run(id); },
      settled: (id) => { pausedOnBusy(id); db.prepare("UPDATE outbox_entries SET delivered_at = '1970-01-01T00:00:00.000Z' WHERE outbox_id = ?").run(id); },
      relaunch_carry: (id) => { pausedOnBusy(id); db.prepare("UPDATE outbox_entries SET message_redelivery_of = 'original' WHERE outbox_id = ?").run(id); },
    };

    it("the census covers every departure marker the policy names", () => {
      expect(Object.keys(DEPART).sort()).toEqual([...DEPARTURE_MARKERS].sort());
    });

    for (const marker of DEPARTURE_MARKERS) {
      it(`${marker}: the row stays open and is reported departed`, () => {
        accept("old", { key: KEY });
        DEPART[marker](messageId("old"));
        expect(row("old").message_state).toBe("attempting");
        const accepted = accept("new", { key: KEY });
        expect(accepted.supersession).toEqual({ key: KEY, superseded: [], notSuperseded: [{ id: "old", reason: "departed", markers: [marker] }] });
        expect(row("old")).toMatchObject({ message_state: "attempting", superseded_by: null });
      });
    }

    it("a gate record closes the row as received, so it is out of scope altogether", () => {
      accept("old", { key: KEY });
      expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull();
      store.recordSocketWrite(messageId("old"), T);
      expect(store.recordReceived(gateRecordAt(messageId("old"), "1970-01-01T00:00:00.000Z"), 1)).toBe(true);
      expect(accept("new", { key: KEY }).supersession).toEqual({ key: KEY, superseded: [], notSuperseded: [] });
      expect(row("old")).toMatchObject({ message_state: "received", superseded_by: null });
    });
  });

  describe("one already-departed case per runtime (CoS 12:01Z)", () => {
    it("Claude (socket hop): a socket write, then a busy pause, is never superseded", () => {
      accept("old", { key: KEY });
      expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull();
      store.recordSocketWrite(messageId("old"), T);
      store.recordHopPause(messageId("old"), "busy", T + 5_000);
      expect(accept("new", { key: KEY }).supersession?.notSuperseded).toEqual([{ id: "old", reason: "departed", markers: ["socket_write"] }]);
    });

    it("Codex (paste hop): a paste that went, then a pause on the try that would press Enter, is never superseded", () => {
      accept("old", { key: KEY });
      expect(store.claimAttempts([must(store.headOf(SEAT))], T)).not.toBeNull();
      store.recordSent(messageId("old"));
      expect(store.claimAttempts([must(store.headOf(SEAT))], T + 10_000)).not.toBeNull();
      store.recordHopPause(messageId("old"), "draft", T + 15_000);
      expect(row("old")).toMatchObject({ attempts: 1 });
      expect(accept("new", { key: KEY }).supersession?.notSuperseded).toEqual([{ id: "old", reason: "departed", markers: ["hop_attempted"] }]);
    });

    it("far seat (far hop): a hand-off the far daemon took is never superseded", () => {
      const far = "dev@rig@stu";
      accept("old", { key: KEY, seat: far });
      expect(store.claimAttempts([must(store.headOf(far))], T)).not.toBeNull();
      store.recordSent(messageId("old"));
      const accepted = accept("new", { key: KEY, seat: far });
      expect(accepted.supersession?.superseded).toEqual([]);
      expect(row("old").superseded_by).toBeNull();
    });
  });

  describe("the race against a delivery claim, both orders (rule 2)", () => {
    it("supersede first: the pump's claim on the row it read finds it no longer open", () => {
      accept("old", { key: KEY });
      pausedOnBusy("old");
      const readByPump = must(store.headOf(SEAT));
      expect(accept("new", { key: KEY }).supersession?.superseded).toEqual(["old"]);
      expect(store.claimAttempts([readByPump], T + 10_000)).toBeNull();
      expect(row("old")).toMatchObject({ message_state: "undeliverable", superseded_by: "new", attempts: 0 });
    });

    it("claim first: the supersede matches nothing, the claim stands, and the new message is still accepted", () => {
      accept("old", { key: KEY });
      pausedOnBusy("old");
      expect(store.claimAttempts([must(store.headOf(SEAT))], T + 10_000)).not.toBeNull();
      expect(accept("new", { key: KEY }).supersession?.notSuperseded).toEqual([{ id: "old", reason: "in_attempt", markers: [] }]);
      expect(row("old")).toMatchObject({ message_state: "attempting", superseded_by: null, attempts: 1 });
      expect(row("new").message_state).toBe("accepted");
    });

    it("a group claim that loses one row to a supersede claims none of them", () => {
      accept("old", { key: KEY });
      accept("other", { seat: "qa@rig" });
      const group = [must(store.headOf(SEAT)), must(store.headOf("qa@rig"))];
      expect(group.map((m) => m.id)).toEqual(["old", "other"]);
      accept("new", { key: KEY });
      expect(store.claimAttempts(group, T)).toBeNull();
      expect(row("other")).toMatchObject({ message_state: "accepted", attempts: 0 });
    });
  });
});

describe("the ReplaceKey value and the Supersession policy (domain, no store)", () => {
  it("refuses an empty key, an over-long key and a key with a space; takes one at the bound", () => {
    const code = (text: string): string | null => { try { replaceKeyOf(text); return null; } catch (e) { return (e as ReplaceKeyError).code; } };
    expect(code("")).toBe("replace_key_empty");
    expect(code("x".repeat(REPLACE_KEY_MAX_LENGTH + 1))).toBe("replace_key_too_long");
    expect(code("two words")).toBe("replace_key_charset");
    expect(code("status\n")).toBe("replace_key_charset");
    expect(code("x".repeat(REPLACE_KEY_MAX_LENGTH))).toBeNull();
    expect(replaceKeyOf("build/42:status@lead_rig-1.0")).toBe("build/42:status@lead_rig-1.0");
  });

  // The decision alone, over facts as the store would read them: no database.
  it("decides over the facts: free rows are superseded, a held or departed row is left with why, in the order given", () => {
    const candidate = (id: string, facts: Omit<SupersessionCandidate, "id">): SupersessionCandidate => ({ id: messageId(id), ...facts });
    const key = replaceKeyOf("status");
    const decision = decideSupersession(key, [
      candidate("never-claimed", { state: "accepted", paused: false, attempts: 0, evidence: [] }),
      candidate("held-now", { state: "attempting", paused: false, attempts: 1, evidence: [] }),
      candidate("paused-free", { state: "attempting", paused: true, attempts: 0, evidence: [] }),
      candidate("held-after-a-send", { state: "attempting", paused: false, attempts: 2, evidence: [] }),
      candidate("paused-after-a-send", { state: "attempting", paused: true, attempts: 1, evidence: [] }),
      candidate("paused-socket", { state: "attempting", paused: true, attempts: 0, evidence: ["socket_write", "settled"] }),
    ]);
    expect(decision).toEqual({
      key: "status",
      superseded: ["never-claimed", "paused-free"],
      notSuperseded: [
        { id: "held-now", reason: "in_attempt", markers: [] },
        { id: "held-after-a-send", reason: "departed", markers: ["hop_attempted"] },
        { id: "paused-after-a-send", reason: "departed", markers: ["hop_attempted"] },
        { id: "paused-socket", reason: "departed", markers: ["socket_write", "settled"] },
      ],
    });
    expect(decideSupersession(key, [])).toEqual({ key: "status", superseded: [], notSuperseded: [] });
  });

  it("names the reason a row was left alone, and the closed reason a superseded one carries", () => {
    expect(whyNotSuperseded(messageId("a"), [])).toEqual({ id: "a", reason: "in_attempt", markers: [] });
    expect(whyNotSuperseded(messageId("a"), ["socket_write"])).toEqual({ id: "a", reason: "departed", markers: ["socket_write"] });
    expect(describeNotSuperseded(whyNotSuperseded(messageId("a"), ["socket_write"]))).toBe("not superseded: a departed");
    expect(describeNotSuperseded(whyNotSuperseded(messageId("a"), []))).toBe("not superseded: a is in an attempt (it may already have been sent)");
    expect(supersededReason(messageId("n"), replaceKeyOf("k"))).toBe("superseded by n (replace key k)");
  });
});

describe("rule 5: a replace key is honoured where the pump accepts, and refused everywhere else (SessionTransport)", () => {
  let db: Database.Database;
  let typed: string[];
  let handed: { replaceKey?: ReplaceKey }[];

  function transport(pumped: boolean): SessionTransport {
    const handOff: Pick<MessageHandOff, "takes" | "accept"> = {
      takes: () => pumped,
      accept: (input) => { handed.push(input); return { kind: "accepted", id: input.id, supersession: { key: KEY, superseded: [messageId("old")], notSuperseded: [] } }; },
    };
    const tmux = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" }),
      capturePaneContent: () => Promise.resolve("idle\n❯ "),
      getPaneCommand: () => Promise.resolve("bash"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: (_s: string, text: string) => { typed.push(text); return Promise.resolve({ ok: true }); },
      get submitInput() { return submitAlias(this); },
      sendKeys: () => Promise.resolve({ ok: true }),
      messageHandOff: stubOf<MessageHandOff>(handOff),
    });
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const node = rigRepo.addNode(rigRepo.createRig("rig").id, mintLogicalId("dev"), { role: "worker", runtime: "terminal" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SEAT, tmuxPane: "%1" });
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
  }
  const outboxRows = (): number => (db.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n;

  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); typed = []; handed = []; new EventBus(new SqliteRigEventLog(db)); });
  afterEach(() => db.close());

  it("a seat the pump serves gets the key in its accept, and the send reports the supersession", async () => {
    const result = await transport(true).send(SEAT, "hello", { actorSession: SENDER, deliveryId: "m1", replaceKey: KEY });
    expect(handed.map((h) => h.replaceKey)).toEqual([KEY]);
    expect(result).toMatchObject({ ok: true, outcome: "retained", supersession: { key: KEY, superseded: ["old"], notSuperseded: [] } });
  });

  it("a seat the pump does not serve refuses a send with a key: nothing written, nothing typed", async () => {
    const result = await transport(false).send(SEAT, "hello", { actorSession: SENDER, deliveryId: "m1", replaceKey: KEY });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "replace_key_unsupported" });
    expect(result.error).toMatch(/not served by it/);
    expect(typed).toEqual([]);
    expect(outboxRows()).toBe(0);
    expect(handed).toEqual([]);
  });

  it("on a pumped seat, a send the pump does not carry (a prompt answer) refuses the key", async () => {
    const result = await transport(true).send(SEAT, "1", { actorSession: SENDER, submitOnly: true, replaceKey: KEY });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "replace_key_unsupported" });
    expect(typed).toEqual([]);
    expect(handed).toEqual([]);
  });

  it("the same sends without a key are unchanged: the direct path types it", async () => {
    const result = await transport(false).send(SEAT, "hello", { actorSession: SENDER, deliveryId: "m1" });
    expect(result.ok).toBe(true);
    expect(typed).toHaveLength(1);
  });
});

describe("two-connection supersede atomicity (workspaces-39r49 L220)", () => {
  it.each(["single", "group"] as const)(
    "holds the write lock across supersede read and close when a %s claim races on a second connection",
    (kind) => {
      const dir = mkdtempSync(join(tmpdir(), "eb1z-race-"));
      const dbPath = join(dir, "supersede.db");
      const a = createDb(dbPath);
      migrate(a, ALL_MIGRATIONS);
      const b = createDb(dbPath);
      b.pragma("busy_timeout = 150");
      try {
        const sa = new MessageStore(a);
        const sb = new MessageStore(b);
        const accept = (id: string, key?: ReplaceKey) => sa.accept(
          { messageClass: "content", id: messageId(id), seat: SEAT, sender: SENDER, body: `b ${id}`, ...(key !== undefined ? { replaceKey: key } : {}) },
          targetNodeAtAdmission(testOutboxPorts(a).seatDirectory, SEAT),
        );
        accept("old", KEY);
        if (kind === "group") accept("other");
        const before = must(sb.headOf(SEAT));
        const state = { claimed: false };
        const originalPrepare = a.prepare.bind(a);
        vi.spyOn(a, "prepare").mockImplementation((sql: string) => {
          const stmt = originalPrepare(sql);
          if (sql.includes("SELECT outbox_id, message_state, message_pause_reason IS NOT NULL AS paused")) {
            const originalAll = stmt.all.bind(stmt);
            vi.spyOn(stmt, "all").mockImplementation((...args: Parameters<typeof stmt.all>) => {
              const rows = originalAll(...args);
              try {
                state.claimed = (kind === "single"
                  ? sb.claimAttempts([before], T)
                  : sb.claimAttempts([before, { ...before, id: messageId("other") }], T)) !== null;
              } catch (err) {
                const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
                if (code !== "SQLITE_BUSY") throw err;
                state.claimed = false;
              }
              return rows;
            });
          }
          return stmt;
        });
        accept("new", KEY);
        const old = a.prepare("SELECT message_state AS state, superseded_by FROM outbox_entries WHERE outbox_id = 'old'").get() as {
          state: string;
          superseded_by: string | null;
        };
        if (state.claimed) expect(old).toEqual({ state: "attempting", superseded_by: null });
        else expect(old).toEqual({ state: "undeliverable", superseded_by: "new" });
      } finally {
        vi.restoreAllMocks();
        a.close();
        b.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
