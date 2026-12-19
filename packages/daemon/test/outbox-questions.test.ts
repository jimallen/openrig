import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// workspaces-pocg.20 (U11c of pocg.9): the question-family methods the queue repository, the watchdog wake obligation and the RSI outbox-unsettled read ask of the
// outbox. Each question is answered over a real migrated database with rows that tell the cases apart, and each answer is also compared with the SQL the reader
// held before it moved (the reference below is that text, copied), so a moved statement that drifted fails here. The wake and obligation paths are pinned
// end to end by the queue, watchdog-pump and RSI D8 suites that already exist; these rows pin the questions themselves.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { daemonOutboxIdAuthority, OUTBOX_DELIVERY_STATES, OUTBOX_ORIGIN_MANUAL_RECORD_TAG, type OutboxCustody, type OutboxUnsettledQuestions } from "../src/domain/outbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { storedTimeOf } from "../src/domain/time-values.js";

let db: Database.Database;
let handler: OutboxHandler;
beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); handler = new OutboxHandler(db); });
afterEach(() => db.close());

const WAKE = "wake-intent-";
const row = (id: string, dest: string, extra: { tags?: string[]; audit?: string; cls?: "nudge"; state?: string; delivery?: string; pump?: 0 | 1; at?: string; rawTags?: string; path?: string | null; prov?: string | null; retired?: string | null; manual?: boolean } = {}) => {
  handler.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "s@r", destinationSession: dest, body: "b", tags: extra.tags, auditPointer: extra.audit, identityProvenance: extra.prov === undefined ? "transport:v1" : extra.prov, ...(extra.manual ? { origin: "manual-record" as const } : {}) }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, dest));
  const set: string[] = []; const vals: unknown[] = [];
  if (extra.cls) { set.push("class = ?"); vals.push(extra.cls); }
  if (extra.state !== undefined) { set.push("message_state = ?"); vals.push(extra.state); }
  if (extra.delivery) { set.push("delivery_state = ?"); vals.push(extra.delivery); }
  if (extra.pump !== undefined) { set.push("message_pump_owned = ?"); vals.push(extra.pump); }
  if (extra.at) { set.push("ts_dispatched = ?"); vals.push(extra.at); }
  if (extra.rawTags !== undefined) { set.push("tags = ?"); vals.push(extra.rawTags); }
  if (extra.path !== undefined) { set.push("delivery_path = ?"); vals.push(extra.path); }
  if (extra.retired !== undefined) { set.push("retired_at = ?"); vals.push(extra.retired); }
  if (set.length > 0) db.prepare(`UPDATE outbox_entries SET ${set.join(", ")} WHERE outbox_id = ?`).run(...vals, id);
};

describe("the outbox answers the questions its readers used to put to the table", () => {
  it("is the port the readers hold: OutboxCustody and OutboxUnsettledQuestions", () => {
    const custody: OutboxCustody = handler;
    const unsettled: OutboxUnsettledQuestions = handler;
    expect([typeof custody.pumpedNudgesFor, typeof unsettled.unsettledGroups]).toEqual(["function", "function"]);
  });

  it("pumpedNudgesFor: the item's nudge rows the pump owns or that are retained, in row order, as the wake reads them", () => {
    row("n1", "a@r", { audit: "q1", cls: "nudge", state: "accepted", pump: 1 });
    row("n2", "a@r", { audit: "q1", cls: "nudge", delivery: "retained" });
    row("n3", "a@r", { audit: "q1", cls: "nudge" });                       // neither pumped nor retained: left out
    row("n4", "a@r", { audit: "q2", cls: "nudge", state: "accepted", pump: 1 }); // another item
    row("n5", "a@r", { audit: "q1", state: "accepted", pump: 1 });          // not a nudge
    expect(handler.pumpedNudgesFor("q1").map((r) => [r.state, r.delivery, r.seat])).toEqual([["accepted", "pending", "a@r"], [null, "retained", "a@r"]]);
    expect(handler.pumpedNudgesFor("none")).toEqual([]);
    const reference = (db.prepare(`SELECT message_state AS state, delivery_state AS delivery, destination_session AS seat, ts_dispatched AS at, message_closed_reason AS reason, ack_evidence AS evidence
      FROM outbox_entries WHERE audit_pointer = ? AND class = 'nudge' AND (message_pump_owned = 1 OR delivery_state = 'retained') ORDER BY rowid`).all("q1") as { state: string | null; delivery: string; seat: string; at: string; reason: string | null; evidence: string | null }[])
      .map((r) => ({ ...r, at: storedTimeOf(r.at) }));
    expect(handler.pumpedNudgesFor("q1")).toEqual(reference);
  });

  it("isCarriedByPump: true for a row with a message state, false without one and for an id that is not there", () => {
    row("c1", "a@r", { state: "attempting", pump: 1 });
    row("c2", "a@r");
    expect([handler.isCarriedByPump("c1"), handler.isCarriedByPump("c2"), handler.isCarriedByPump("missing")]).toEqual([true, false, false]);
  });

  it("pendingWakePeers: pending peers of one destination and prefix carrying the correlation, apart from the ones whose saved tags are not JSON", () => {
    const corr = "queue:return:q9";
    row(`${WAKE}b`, "a@r", { tags: [corr] });
    row(`${WAKE}a`, "a@r", { tags: ["x", corr] });
    row(`${WAKE}other-dest`, "z@r", { tags: [corr] });
    row(`${WAKE}other-corr`, "a@r", { tags: ["queue:return:q1"] });
    row("not-a-wake-id", "a@r", { tags: [corr] });
    row(`${WAKE}done`, "a@r", { tags: [corr], delivery: "delivered" });
    row(`${WAKE}pumped`, "a@r", { tags: [corr], state: "accepted", pump: 1 });
    row(`${WAKE}damaged`, "a@r", { rawTags: `{"not json ${corr}"` });
    row(`${WAKE}damaged-other`, "a@r", { rawTags: `{"not json queue:return:q1"` });
    expect(handler.pendingWakePeers("a@r", WAKE, corr, false)).toEqual({ carrying: [`${WAKE}a`, `${WAKE}b`, `${WAKE}pumped`], unreadableTags: [] });
    // damaged tags that are not valid JSON but quote the correlation as a string
    row(`${WAKE}damaged-quoted`, "a@r", { rawTags: `["${corr}"` });
    expect(handler.pendingWakePeers("a@r", WAKE, corr, false).unreadableTags).toEqual([`${WAKE}damaged-quoted`]);
    expect(handler.pendingWakePeers("a@r", WAKE, corr, true).carrying).toEqual([`${WAKE}a`, `${WAKE}b`]);
    row(`${WAKE}pumped-damaged`, "a@r", { rawTags: `["${corr}"`, state: "accepted", pump: 1 });
    expect(handler.pendingWakePeers("a@r", WAKE, corr, false).unreadableTags).toEqual([`${WAKE}damaged-quoted`, `${WAKE}pumped-damaged`]);
    expect(handler.pendingWakePeers("a@r", WAKE, corr, true).unreadableTags).toEqual([`${WAKE}damaged-quoted`]);
  });

  it("abandonedWakeClaims: wake intents left `sending` with no message state and not on the native path, with their seat", () => {
    row(`${WAKE}1`, "a@r", { delivery: "sending", path: null });
    row(`${WAKE}2`, "b@r", { delivery: "sending", path: "tmux" });
    row(`${WAKE}3`, "c@r", { delivery: "sending", path: "native" });
    row(`${WAKE}4`, "d@r", { delivery: "sending", path: null, state: "attempting", pump: 1 });
    row(`${WAKE}5`, "e@r", { delivery: "pending" });
    row("other-1", "f@r", { delivery: "sending", path: null });
    expect(handler.abandonedWakeClaims(WAKE)).toEqual([{ id: `${WAKE}1`, seat: "a@r" }, { id: `${WAKE}2`, seat: "b@r" }]);
  });

  it("hasNewerOpenWatchdogWake: a later open row of the same job; not an earlier one, another job, a closed one or a different family", () => {
    row("guard-watchdog-1", "a@r", { audit: "job1", state: "accepted", pump: 1 });
    expect(handler.hasNewerOpenWatchdogWake("guard-watchdog-1", "job1")).toBe(false);
    row("guard-watchdog-2", "a@r", { audit: "job2", state: "accepted", pump: 1 });
    row("other-3", "a@r", { audit: "job1", state: "accepted", pump: 1 });
    row("guard-watchdog-4", "a@r", { audit: "job1", delivery: "delivered" });
    expect(handler.hasNewerOpenWatchdogWake("guard-watchdog-1", "job1")).toBe(false);
    row("guard-watchdog-5", "a@r", { audit: "job1", state: "received", pump: 1 });
    expect(handler.hasNewerOpenWatchdogWake("guard-watchdog-1", "job1")).toBe(true);
    expect(handler.hasNewerOpenWatchdogWake("guard-watchdog-5", "job1")).toBe(false);
  });

  it("unsettledGroups and unreadableTagRows: grouped as the detector read them, manual records and retired rows left out", () => {
    const now = Date.now(); const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
    const lookback = ago(24 * 7); const stale = ago(24);
    row("u1", "a@r", { at: ago(30) }); row("u2", "a@r", { at: ago(30) }); row("u3", "a@r", { at: ago(2) });
    row("u4", "a@r", { at: ago(24 * 9) }); row("u5", "a@r", { at: ago(30), prov: null });
    row("u6", "a@r", { at: ago(30), retired: ago(1) });
    row("u7", "a@r", { at: ago(30), manual: true });
    expect((db.prepare("SELECT tags FROM outbox_entries WHERE outbox_id = 'u7'").get() as { tags: string }).tags).toContain(OUTBOX_ORIGIN_MANUAL_RECORD_TAG);
    row("u8", "a@r", { at: ago(30), rawTags: "{broken" });
    row("u9", "a@r", { at: ago(30), state: "attempting", pump: 1 });
    const groups = handler.unsettledGroups(lookback, stale);
    expect(groups.find((g) => g.prov === "transport:v1" && g.state === "pending" && g.band === "window")).toMatchObject({ n: 3, damaged: 1 });
    expect(groups.find((g) => g.prov === "(unattributed)")).toMatchObject({ n: 1, band: "window" });
    expect(groups.find((g) => g.band === "young")).toMatchObject({ n: 1 });
    expect(groups.find((g) => g.band === "legacy")).toMatchObject({ n: 1 });
    expect(groups.reduce((sum, g) => sum + g.n, 0)).toBe(6);   // u1 u2 u8 | u5 | u3 | u4: not u6 (retired), u7 (manual), u9 (pump)
    expect(handler.unreadableTagRows()).toEqual(["u8"]);
    const known = OUTBOX_DELIVERY_STATES.map((s) => `'${s}'`).join(", ");
    const reference = db.prepare(`SELECT coalesce(identity_provenance, '(unattributed)') AS prov,
        CASE WHEN delivery_state IN (${known}) THEN delivery_state ELSE 'other' END AS state,
        CASE WHEN ts_dispatched >= ? THEN CASE WHEN ts_dispatched < ? THEN 'window' ELSE 'young' END ELSE 'legacy' END AS band,
        count(*) AS n, min(rowid) AS firstId, max(rowid) AS lastId, min(ts_dispatched) AS firstSeen, max(ts_dispatched) AS lastSeen,
        sum(CASE WHEN tags IS NOT NULL AND NOT json_valid(tags) THEN 1 ELSE 0 END) AS damaged
      FROM outbox_entries WHERE retired_at IS NULL AND message_state IS NULL
        AND NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END) WHERE value = ?)
      GROUP BY prov, state, band`).all(lookback, stale, OUTBOX_ORIGIN_MANUAL_RECORD_TAG);
    expect(groups).toEqual(reference);
  });

  it("bindGuardIfUnbound: binds a row that has none and never replaces one it has", () => {
    row("g1", "a@r");
    handler.bindGuardIfUnbound("g1", { seat: "first" });
    handler.bindGuardIfUnbound("g1", { seat: "second" });
    expect(db.prepare("SELECT guard_binding AS b FROM outbox_entries WHERE outbox_id = 'g1'").get()).toEqual({ b: JSON.stringify({ seat: "first" }) });
    expect(() => { handler.bindGuardIfUnbound("missing", { seat: "x" }); }).not.toThrow();
  });

  it("failSupersededWake: fails a pending row with the given tags and says so; a settled or absent row is left alone and says false", () => {
    row("f1", "a@r", { tags: ["t"] }); row("f2", "a@r", { delivery: "delivered" });
    expect(handler.failSupersededWake("f1", ["t", "queue:wake-superseded"])).toBe(true);
    expect(db.prepare("SELECT delivery_state AS d, tags FROM outbox_entries WHERE outbox_id = 'f1'").get()).toEqual({ d: "failed", tags: JSON.stringify(["t", "queue:wake-superseded"]) });
    expect(handler.failSupersededWake("f1", ["again"])).toBe(false);
    expect(handler.failSupersededWake("f2", ["x"])).toBe(false);
    expect(handler.failSupersededWake("missing", ["x"])).toBe(false);
  });
});
