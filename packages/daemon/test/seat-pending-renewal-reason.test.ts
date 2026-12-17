// workspaces-exp7: a --when-idle handover requested by a seat runs at its next idle boundary, or records a named reason it did not.
// Seen on exec-cos@openrig 2026-12-08 (87adc5a0, 3511bfd3): the seat sat idle at its prompt many times, the request expired, and
// rig seat renewals said only "The renewal expired without executing."
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { PendingRenewalSweep, renewalWaitReason, type RenewalObservation } from "../src/domain/seat-pending-renewal.js";
import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import type { LiveSeatState } from "../src/domain/idle-seat-alert.js";

const seat = sessionName("exec-cos@openrig");
const requested = new Date("2026-12-08T21:56:35.000Z");

const idle: LiveSeatState = "idle";
const chief: string | null = "exec-cos@openrig";

function idleAtPromptWithOpenWork(openRows: number) {
  const at = instantOf(requested);
  const history = [{ state: "idle" as const, reason: "Stop", evidenceSource: "runtime_hook" as const, sampledAt: at, evidence: "Stop", eventAt: at, rawEvent: "Stop", rawSubtype: null, runtime: "claude-code" }];
  return { seat: { sessionName: seat, logicalId: logicalId("exec.cos"), runtime: "claude-code", running: true }, history, ownedWork: openRows,
    liveState: idle, backgroundJobs: 0, orchestrator: chief, now: requested, thresholdMinutes: 0 };
}

/** The detail column of the only row: SqlitePendingRenewal returns it beside the PendingRenewal fields. */
function detailOf(rows: readonly object[]): string {
  const row = rows[0];
  return row !== undefined && "detail" in row && typeof row.detail === "string" ? row.detail : "";
}

function sqliteStore() {
  const db: Database.Database = createDb();
  migrate(db, ALL_MIGRATIONS);
  return new SqlitePendingRenewal(db);
}

describe("exp7: a deferred handover runs at an idle boundary or names why not", () => {
  it("a seat idle at its prompt with open queue work is handed over at its next idle boundary", async () => {
    const store = sqliteStore();
    const expiresAt = new Date(requested.getTime() + 2 * 3_600_000);
    store.create({ id: "3511bfd3", seat, requestedAt: requested.toISOString(), expiresAt: expiresAt.toISOString(), source: "rebuild", reason: "context", requestedBy: "exec-cos@openrig", state: "pending" });
    let clock = new Date(requested.getTime() + 60_000);
    const handedOver: string[] = [];
    const sweep = new PendingRenewalSweep({
      pending: () => store.pending(), clock: { now: () => instantOf(clock) }, expireDue: (now) => { store.expireDue(now); },
      observe: (): Promise<RenewalObservation> => Promise.resolve({ facts: { ...idleAtPromptWithOpenWork(3), now: clock }, backgroundEvidence: "observed" }),
      hold: () => Promise.resolve(null), claim: (id, now) => store.claim(id, now),
      handover: async (row, beforeCutover) => { if (!await beforeCutover()) return { ok: false }; handedOver.push(row.id); return { ok: true }; },
      defer: (id, detail) => { store.defer(id, detail); }, failPending: (id, detail) => { store.failPending(id, detail); }, finish: (id, state, detail) => { store.finish(id, state, detail); },
    });
    for (let minute = 1; minute <= 121; minute += 1) { clock = new Date(requested.getTime() + minute * 60_000); await sweep.sweep(); }
    expect(handedOver).toEqual(["3511bfd3"]);  // at the first sweep: open work does not block a handover between turns
    expect(store.list(seat)).toMatchObject([{ id: "3511bfd3", state: "completed" }]);
  });

  it("a reason recorded while the request waited survives its expiry", () => {
    const store = sqliteStore();
    store.create({ id: "r1", seat, requestedAt: requested.toISOString(), expiresAt: new Date(requested.getTime() + 60_000).toISOString(), source: "rebuild", reason: "context", requestedBy: "exec-cos@openrig", state: "pending" });
    store.defer("r1", "Relaunch held: lease");
    store.expireDue(new Date(requested.getTime() + 60_000).toISOString());
    expect(store.list(seat)).toMatchObject([{ state: "expired" }]);
    expect(detailOf(store.list(seat))).toContain("Relaunch held: lease");
  });

  // Shape B (exec-cos 16:35Z): "when idle" means between turns. The idle alert's own questions do not hold a handover back.
  it.each([
    ["open queue work", (f: ReturnType<typeof idleAtPromptWithOpenWork>) => ({ ...f, ownedWork: 7 })],
    ["no orchestrator in the topology", (f: ReturnType<typeof idleAtPromptWithOpenWork>) => ({ ...f, orchestrator: null })],
    ["an idle spell shorter than any alert threshold", (f: ReturnType<typeof idleAtPromptWithOpenWork>) => ({ ...f, thresholdMinutes: 600 })],
  ])("%s does not hold an idle seat's handover back", (_name, shape) => {
    expect(renewalWaitReason({ facts: shape(idleAtPromptWithOpenWork(0)), backgroundEvidence: "observed" })).toBeNull();
  });

  // Shape A: every sweep that does not execute says why on the row, and expiry keeps the last reason.
  type Facts = ReturnType<typeof idleAtPromptWithOpenWork>;
  const waiting: [string, (f: Facts) => Facts | null, RenewalObservation["backgroundEvidence"], RegExp][] = [
    ["the seat is working", (f) => ({ ...f, liveState: "working" }), "observed", /working/i],
    ["the seat waits on a person", (f) => ({ ...f, liveState: "needs_input" }), "observed", /needs input|waiting on a person/i],
    ["the seat runs background jobs", (f) => ({ ...f, ownedWork: 0, backgroundJobs: 2 }), "observed", /2 background jobs?/i],
    ["the seat is not found running", () => null, "observed", /not found running/i],
    ["the seat is stopped", (f) => ({ ...f, seat: { ...f.seat, running: false } }), "observed", /the seat is not running/i],
    ["the seat's live state is unknown", (f) => ({ ...f, liveState: "unknown" }), "observed", /live state is unknown/i],
    ["the seat has no idle spell on record", (f) => ({ ...f, history: [] }), "observed", /no idle spell/i],
    ["background jobs could not be read", (f) => ({ ...f, ownedWork: 0 }), "failed", /background jobs? (could not|unreadable|unavailable)/i],
    ["a codex or pi seat needs a second idle sweep", (f) => ({ ...f, ownedWork: 0 }), "unsupported", /second idle sweep/i],
  ];
  it.each(waiting)("%s: the pending row names it, and expiry keeps it", async (_name, shape, evidence, said) => {
    const store = sqliteStore();
    store.create({ id: "w1", seat, requestedAt: requested.toISOString(), expiresAt: new Date(requested.getTime() + 90_000).toISOString(), source: "rebuild", reason: "context", requestedBy: "exec-cos@openrig", state: "pending" });
    let clock = new Date(requested.getTime() + 60_000);
    const sweep = new PendingRenewalSweep({
      pending: () => store.pending(), clock: { now: () => instantOf(clock) }, expireDue: (now) => { store.expireDue(now); },
      observe: (): Promise<RenewalObservation | null> => { const facts = shape({ ...idleAtPromptWithOpenWork(3), now: clock }); return Promise.resolve(facts ? { facts, backgroundEvidence: evidence } : null); },
      hold: () => Promise.resolve(null), claim: (id, now) => store.claim(id, now),
      handover: async (_row, beforeCutover) => ({ ok: await beforeCutover() }),
      defer: (id, detail) => { store.defer(id, detail); }, failPending: (id, detail) => { store.failPending(id, detail); }, finish: (id, state, detail) => { store.finish(id, state, detail); },
    });
    await sweep.sweep();
    expect(store.list(seat)).toMatchObject([{ state: "pending" }]);
    expect(detailOf(store.list(seat))).toMatch(said);
    clock = new Date(requested.getTime() + 120_000);
    await sweep.sweep();
    expect(store.list(seat)).toMatchObject([{ state: "expired" }]);
    expect(detailOf(store.list(seat))).toMatch(/^The renewal expired without executing\. Waiting \(last check 2026-12-08T21:57:35\.000Z\): /);
    expect(detailOf(store.list(seat))).toMatch(said);
  });

  it("the final check inside the lifecycle lease names what it saw when it stops the cutover", async () => {
    const store = sqliteStore();
    store.create({ id: "f1", seat, requestedAt: requested.toISOString(), expiresAt: new Date(requested.getTime() + 600_000).toISOString(), source: "rebuild", reason: "context", requestedBy: "exec-cos@openrig", state: "pending" });
    let live: LiveSeatState = "idle";
    const sweep = new PendingRenewalSweep({
      pending: () => store.pending(), clock: { now: () => instantOf(new Date(requested.getTime() + 60_000)) }, expireDue: (now) => { store.expireDue(now); },
      observe: (): Promise<RenewalObservation> => Promise.resolve({ facts: { ...idleAtPromptWithOpenWork(0), liveState: live }, backgroundEvidence: "observed" }),
      hold: () => Promise.resolve(null), claim: (id, now) => store.claim(id, now),
      handover: async (_row, beforeCutover) => { live = "working"; return { ok: await beforeCutover() }; },
      defer: (id, detail) => { store.defer(id, detail); }, failPending: (id, detail) => { store.failPending(id, detail); }, finish: (id, state, detail) => { store.finish(id, state, detail); },
    });
    await sweep.sweep();
    expect(store.list(seat)).toMatchObject([{ state: "pending" }]);
    expect(detailOf(store.list(seat))).toBe("Waiting (last check 2026-12-08T21:57:35.000Z): final check: the seat is working");
  });
});
