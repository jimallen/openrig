import { instantOf } from "../src/domain/time-values.js";
// OF-182: the post-restart prompt. The send is faked and the clock is a counter; the outbox is the real handler on an
// in-memory database. Nothing here reaches a seat, a socket or tmux.
import { describe, it, expect, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import {
  PostRestartNotifier, needsPostRestartPrompt, postRestartDeliveryId, postRestartText, POST_RESTART_SENDER,
  type PostRestartDeps, type PostRestartSendResult,
} from "../src/domain/post-restart-notifier.js";
import type { RestoreNodeResult, RestoreResult } from "../src/domain/restore-result.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { must } from "./helpers/must.js";

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

const T0 = Date.parse("2026-10-30T18:00:00.000Z");
/** The seat's session start: deliberately not the handling time, so a timestamp taken from the clock fails. */
const SEAT_START = "2026-10-30T17:59:00.000Z";

interface Sent { sessionName: string; text: string; deliveryId: string; actorSession: string; waitForIdleMs: number }

function make(opts: { script?: PostRestartSendResult[]; enabled?: boolean; sessions?: Record<string, string | null>; startedAt?: Record<string, string>; over?: Partial<PostRestartDeps> } = {}) {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  dbs.push(db);
  const outbox = new OutboxHandler(db);
  const clock = { t: T0 };
  const sent: Sent[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const script = [...(opts.script ?? [])];
  const sessions: Record<string, string | null> = opts.sessions ?? { "node-a": "dev-a@rig1", "node-b": "dev-b@rig1", "node-c": "dev-c@rig1", "node-d": "dev-d@rig1" };
  const notifier = new PostRestartNotifier({
    enabled: () => opts.enabled ?? true,
    sessionOf: (nodeId) => (sessions[nodeId] ? { name: mintSessionName(sessions[nodeId]), startedAt: opts.startedAt?.[nodeId] ?? SEAT_START } : null),
    log: (line) => logs.push(line),
    rigNameOf: () => "rig1",
    send: (sessionName, text, o) => {
      sent.push({ sessionName, text, ...o });
      return Promise.resolve(script.shift() ?? { ok: true, verified: true });
    },
    outbox,
    clock: { now: () => instantOf(new Date(clock.t)) },
    sleep: (ms) => { sleeps.push(ms); clock.t += ms; return Promise.resolve(); },
    firstDelayMs: 20_000,
    retryEveryMs: 60_000,
    windowMs: 30 * 60_000,
    waitForIdleMs: 60_000,
    ...opts.over,
  });
  return { db, outbox, notifier, sent, sleeps, clock, logs };
}

function node(nodeId: string, status: RestoreNodeResult["status"], extra: Partial<RestoreNodeResult> = {}): RestoreNodeResult {
  return { nodeId: mintNodeId(nodeId), logicalId: mintLogicalId(nodeId.replace("node-", "dev.")), status, ...extra };
}

function result(nodes: RestoreNodeResult[]): RestoreResult {
  return { snapshotId: "snap-1", preRestoreSnapshotId: null, rigResult: "fully_restored", nodes, warnings: [] };
}

describe("who gets the prompt", () => {
  it("resumed → a prompt", () => {
    expect(needsPostRestartPrompt(node("node-a", "resumed"))).toBe(true);
  });

  it.each(["fresh", "fresh-primed", "rebuilt", "awaiting-decision", "failed", "attention_required", "operator_recovered"] as const)(
    "%s → no prompt (a new conversation with its own startup context, or no running session)", (status) => {
      expect(needsPostRestartPrompt(node("node-a", status))).toBe(false);
    });

  it("a restore with mixed outcomes sends exactly once, to each resumed seat", async () => {
    const f = make();
    const out = await f.notifier.onRestoreCompleted({ seq: 41, rigId: mintRigId("rig-1"), result: result([
      node("node-a", "resumed"), node("node-b", "fresh-primed"),
      node("node-d", "rebuilt"),
    ]) });
    expect(f.sent.map((s) => [s.sessionName, s.deliveryId, s.actorSession])).toEqual([["dev-a@rig1", "post-restart-41-node-a", POST_RESTART_SENDER]]);
    expect(out).toEqual([{ nodeId: "node-a", sessionName: mintSessionName("dev-a@rig1"), outcome: "delivered", attempts: 1 }]);
  });
});

describe("the prompt", () => {
  it("says the seat was restarted and when, what stopped, that a detached process may survive, and to check before restarting", () => {
    const text = postRestartText({ rigName: "eztrack", restartedAt: "2026-10-30T18:00:20.000Z" });
    for (const phrase of ["restarted at 2026-10-30T18:00:20.000Z", "rig eztrack", "stopped with it", "wake-up timer",
      "may still be running", "handover and notes", "see what is actually running", "so nothing runs twice"]) {
      expect(text).toContain(phrase);
    }
  });

  it("a control character in the rig name is removed", () => {
    expect(postRestartText({ rigName: "ez\u001b[201~track", restartedAt: "t" })).toContain("rig ez[201~track");
  });

  it("the text handed to the transport carries no C0/C1 control (OF-169), whatever the rig name holds", async () => {
    const f = make({ over: { rigNameOf: () => "ez\u001b[201~\u0007\u009b2Jtrack\u0000" } });
    await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(f.sent).toHaveLength(1);
    const hasControl = Array.from(must(f.sent[0]).text).some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
    });
    expect(hasControl).toBe(false);
    expect(must(f.sent[0]).text).toContain("rig ez[201~2Jtrack was restored");
  });

  it("goes out after the first delay, with an idle wait, as restore@system", async () => {
    const f = make();
    await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(f.sleeps[0]).toBe(20_000);
    expect(f.sent[0]).toMatchObject({ waitForIdleMs: 60_000, actorSession: "restore@system" });
    expect(must(f.sent[0]).text).toBe(postRestartText({ rigName: "rig1", restartedAt: SEAT_START }));
  });

  it("OF-184: 'restarted at' is the seat's session start, not the handling time (the clock is 20 s past T0 when it is sent)", async () => {
    const f = make({ startedAt: { "node-a": "2026-10-30T17:58:12.000Z" } });
    await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(must(f.sent[0]).text).toContain("restarted at 2026-10-30T17:58:12.000Z");
    expect(must(f.sent[0]).text).not.toContain(new Date(T0 + 20_000).toISOString());
  });
});

describe("OF-184: a seat replaced inside the window", () => {
  const RESTORED_AT = "2026-10-30T18:00:00.000Z";

  it("a session started after the restore completed gets no 'resumed' prompt and no row", async () => {
    const f = make({ startedAt: { "node-a": "2026-10-30T18:05:00.000Z" } });
    const out = await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]), createdAt: RESTORED_AT });
    expect(out[0]).toMatchObject({ outcome: "replaced", attempts: 0 });
    expect(f.sent).toHaveLength(0);
    expect(f.outbox.getById("post-restart-7-node-a")).toBeNull();
  });

  it("a seat replaced after a few busy retries stops at the replacement: nothing is sent to it", async () => {
    const startedAt: Record<string, string> = { "node-a": SEAT_START };
    const sends: string[] = [];
    const f = make({
      startedAt,
      over: {
        // the first attempt is refused (seat busy); by the next one the seat has been launched again
        send: (sessionName) => { sends.push(sessionName); startedAt["node-a"] = "2026-10-30T18:03:00.000Z"; return Promise.resolve({ ok: false, reason: "not_idle" }); },
      },
    });
    const out = await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]), createdAt: RESTORED_AT });
    expect(sends).toHaveLength(1);
    expect(out[0]).toMatchObject({ outcome: "replaced", attempts: 1 });
    expect(f.outbox.getById("post-restart-7-node-a")).toBeNull();
  });

  it("a session that started before (or at) the restore is the resumed seat and is sent to", async () => {
    const f = make({ startedAt: { "node-a": RESTORED_AT } });
    const out = await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]), createdAt: RESTORED_AT });
    expect(out[0]).toMatchObject({ outcome: "delivered" });
  });

  it("the window runs from the restore, not from when a re-derived event is handled", async () => {
    const f = make({ startedAt: { "node-a": "2026-10-30T17:30:00.000Z" }, script: Array.from({ length: 100 }, () => ({ ok: false, reason: "not_idle" })) });
    // restored 25 minutes before T0: 5 minutes of window left
    const out = await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]), createdAt: new Date(T0 - 25 * 60_000).toISOString() });
    expect(out[0]).toMatchObject({ outcome: "undelivered" });
    expect(f.sent.length).toBe(5);
  });
});

describe("OF-184: retry log noise", () => {
  it("a seat busy for the whole window logs the refusal once, plus the window-closed line", async () => {
    const f = make({ script: Array.from({ length: 100 }, () => ({ ok: false, reason: "target_needs_input" })) });
    await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(f.sent.length).toBe(30);
    expect(f.logs.filter((l) => l.includes("not delivered (target_needs_input)"))).toHaveLength(1);
    expect(f.logs).toContain("[post-restart] dev-a@rig1: attempt 1 not delivered (target_needs_input); retrying every 60000 ms until the window closes");
    expect(f.logs.filter((l) => l.includes("not delivered within the window"))).toHaveLength(1);
  });

  it("names the session when an hc delivery is unconfirmed and is not retried", async () => {
    const f = make({ script: [{ ok: false, path: "hc", reason: "delivery_outcome_unknown" }] });
    const out = await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "unconfirmed", attempts: 1 });
    expect(f.logs).toContain("[post-restart] dev-a@rig1: delivery_outcome_unknown; not retried (it may still arrive)");
    expect(f.sent).toHaveLength(1);
  });

  it("reports an unavailable reason if an injected outbox changes the result after classification", async () => {
    const shared: PostRestartSendResult = { ok: false, path: "hc", reason: "delivery_outcome_unknown" };
    const f = make({ script: [shared] });
    const mark = f.outbox.markIndeterminate.bind(f.outbox);
    vi.spyOn(f.outbox, "markIndeterminate").mockImplementation((...args) => {
      Reflect.deleteProperty(shared, "reason");
      return mark(...args);
    });
    const out = await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "unconfirmed", attempts: 1 });
    expect(out[0]).not.toHaveProperty("detail");
    expect(f.logs).toEqual(["[post-restart] dev-a@rig1: delivery reason unavailable; not retried (it may still arrive)"]);
    expect(f.sent).toHaveLength(1);
    expect(f.outbox.getById("post-restart-9-node-a")?.deliveryState).toBe("indeterminate");
  });

  it("a different refusal reason is logged again", async () => {
    const f = make({ script: [{ ok: false, reason: "not_idle" }, { ok: false, reason: "target_needs_input" }, { ok: false, reason: "target_needs_input" }, { ok: true }] });
    await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(f.logs).toHaveLength(2);
  });
});

describe("delivery and the outbox", () => {
  it("tmux: the row is recorded under the delivery id and settled delivered with the send's label", async () => {
    const f = make({ script: [{ ok: true, verified: true }] });
    await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    const row = f.outbox.getById(postRestartDeliveryId(7, mintNodeId("node-a")));
    expect(row).toMatchObject({ senderSession: "restore@system", destinationSession: "dev-a@rig1", deliveryState: "delivered" });
    expect(f.db.prepare("SELECT delivery_path AS p, ack_evidence AS e FROM outbox_entries WHERE outbox_id = ?").get("post-restart-7-node-a")).toEqual({ p: "tmux", e: "render_verified" });
  });

  it("native: the transport's own row is the record; nothing more is written", async () => {
    const f = make({ script: [{ ok: true, path: "native" }] });
    const out = await f.notifier.onRestoreCompleted({ seq: 7, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "native_written", attempts: 1 });
    expect(f.outbox.getById("post-restart-7-node-a")).toBeNull(); // the fake transport wrote none
  });

  it("a seat that is busy or at a prompt is not interrupted: the attempt repeats until it moves on, then lands once", async () => {
    const f = make({ script: [{ ok: false, reason: "target_needs_input" }, { ok: false, reason: "not_idle" }, { ok: true, verified: false }] });
    const out = await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "delivered", attempts: 3 });
    expect(f.sleeps).toEqual([20_000, 60_000, 60_000]);
    expect(new Set(f.sent.map((s) => s.deliveryId))).toEqual(new Set(["post-restart-9-node-a"]));
    expect(f.outbox.getById("post-restart-9-node-a")?.deliveryState).toBe("delivered");
  });

  it("held by the typing guard: left as the guard's held row, not retried", async () => {
    const f = make({ script: [{ ok: true, outcome: "retained", reason: "typing_guard_enabled" }] });
    const out = await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "retained", attempts: 1 });
    expect(f.sent).toHaveLength(1);
  });

  it("past the window: recorded failed with the last reason, and not tried again", async () => {
    const f = make({ script: Array.from({ length: 100 }, () => ({ ok: false, reason: "target_needs_input" })) });
    const out = await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "undelivered", detail: "target_needs_input" });
    expect(f.sent.length).toBe(30); // 20 s, then one attempt a minute inside 30 minutes
    expect(f.db.prepare("SELECT delivery_state AS s, ack_detail AS d FROM outbox_entries WHERE outbox_id = 'post-restart-9-node-a'").get())
      .toEqual({ s: "failed", d: "post-restart window closed: target_needs_input" });
  });

  // 43k2.54 F2 / workspaces-qut5b: the transport answers a throw that may have followed the write as delivery_outcome_unknown
  // on every path, not only hc. The notifier must not retry it, or call it already_sent or failed.
  it("a tmux send whose outcome is unknown is unconfirmed on the first attempt: recorded indeterminate, never retried", async () => {
    const f = make({ script: [{ ok: false, reason: "delivery_outcome_unknown", error: "input may have landed" }, { ok: true, verified: true }] });
    const out = await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "unconfirmed", attempts: 1, detail: "delivery_outcome_unknown" });
    expect(f.sent).toHaveLength(1);
    expect(f.sleeps).toEqual([20_000]);
    expect(f.outbox.getById("post-restart-9-node-a")?.deliveryState).toBe("indeterminate");
  });

  it("a row the transport already settled indeterminate is reported unconfirmed at once, not already_sent after a wait", async () => {
    const f = make();
    const settleThenAnswerUnknown: PostRestartDeps["send"] = (sessionName, text, o) => {
      f.sent.push({ sessionName, text, ...o });
      f.outbox.record({ outboxId: o.deliveryId, senderSession: POST_RESTART_SENDER, destinationSession: sessionName, body: text,
        auditPointer: o.deliveryId, identityProvenance: "transport:v1", messageClass: "content" }, targetNode.unrecorded("test: the transport's own row"));
      f.outbox.markIndeterminate(o.deliveryId);
      return Promise.resolve({ ok: false, reason: "delivery_outcome_unknown" });
    };
    const g = make({ over: { send: settleThenAnswerUnknown, outbox: f.outbox } });
    const out = await g.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "unconfirmed", attempts: 1 });
    expect(f.sent).toHaveLength(1);
    expect(g.sleeps).toEqual([20_000]);
    expect(f.outbox.getById("post-restart-9-node-a")?.deliveryState).toBe("indeterminate");
  });

  it("no running session for the node within the window: nothing sent, no row", async () => {
    const f = make({ sessions: {} });
    const out = await f.notifier.onRestoreCompleted({ seq: 9, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(out[0]).toMatchObject({ outcome: "no_session", attempts: 0 });
    expect(f.sent).toHaveLength(0);
    expect(f.outbox.getById("post-restart-9-node-a")).toBeNull();
  });
});

describe("idempotent per restore; an off switch", () => {
  it("the same restore event again sends nothing (the row exists)", async () => {
    const f = make();
    const ev = { seq: 12, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) };
    await f.notifier.onRestoreCompleted(ev);
    const sleepsBefore = f.sleeps.length;
    const again = await f.notifier.onRestoreCompleted(ev);
    expect(f.sent).toHaveLength(1);
    expect(f.sleeps.length).toBe(sleepsBefore); // settled at once: no first delay for a prompt already sent
    expect(again).toEqual([{ nodeId: "node-a", sessionName: null, outcome: "already_sent", attempts: 0 }]);
  });

  it("the same restore delivered twice at once (a retry while the first still waits): one send", async () => {
    const f = make();
    const ev = { seq: 12, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) };
    const [a, b] = await Promise.all([f.notifier.onRestoreCompleted(ev), f.notifier.onRestoreCompleted(ev)]);
    expect(f.sent).toHaveLength(1);
    expect([must(a[0]).outcome, must(b[0]).outcome].sort()).toEqual(["already_sent", "delivered"]);
  });

  it("a later restore of the same seat is a new prompt", async () => {
    const f = make();
    await f.notifier.onRestoreCompleted({ seq: 12, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    await f.notifier.onRestoreCompleted({ seq: 30, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) });
    expect(f.sent.map((s) => s.deliveryId)).toEqual(["post-restart-12-node-a", "post-restart-30-node-a"]);
  });

  it("recovery.post_restart_prompt off: nothing is sent", async () => {
    const f = make({ enabled: false });
    expect(await f.notifier.onRestoreCompleted({ seq: 12, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) })).toEqual([]);
    expect(f.sent).toHaveLength(0);
  });
});

// OF-192: on the tmux path the row is recorded AFTER the send (the path records nothing itself). A crash between the two
// leaves no row, so the next boot sends the prompt again. That is a deliberate trade-off, pinned here so a change to it is a
// decision: recording BEFORE the send would turn the same crash into a LOST prompt (a row under the id means "done"), and a
// lost prompt is the costly error (eztrack, ~40 minutes) while a duplicate is one harmless advisory line. The native path
// records before it writes, so it has no such window.
describe("OF-192: a crash between the tmux send and the outbox record resends the prompt once on the next boot", () => {
  it("the record never happened, the restart re-derives, the prompt is sent a second time, then settles", async () => {
    const f = make();
    const crashing = new PostRestartNotifier({
      enabled: () => true, sessionOf: () => ({ name: mintSessionName("dev-a@rig1"), startedAt: SEAT_START }), rigNameOf: () => "rig1",
      send: (sessionName, text, o) => { f.sent.push({ sessionName, text, ...o }); return Promise.resolve({ ok: true, verified: true }); },
      outbox: {
        getById: (id) => f.outbox.getById(id), markDelivered: (id, l) => f.outbox.markDelivered(id, l), markFailed: (id, l) => f.outbox.markFailed(id, l), markIndeterminate: (id, l) => f.outbox.markIndeterminate(id, l),
        record: () => { throw new Error("process died before the record"); },
      },
      clock: { now: () => instantOf(new Date(f.clock.t)) }, sleep: (ms) => { f.clock.t += ms; return Promise.resolve(); },
    });
    const ev = { seq: 77, rigId: mintRigId("rig-1"), result: result([node("node-a", "resumed")]) };
    await expect(crashing.onRestoreCompleted(ev)).rejects.toThrow("process died");
    expect(f.sent).toHaveLength(1);
    expect(f.outbox.getById("post-restart-77-node-a")).toBeNull(); // the premise: the send happened, no row

    const boot = await f.notifier.onRestoreCompleted(ev); // the next boot's re-derive (a fresh notifier over the same outbox)
    expect(boot).toEqual([{ nodeId: "node-a", sessionName: mintSessionName("dev-a@rig1"), outcome: "delivered", attempts: 1 }]);
    expect(f.sent.map((s) => s.deliveryId)).toEqual(["post-restart-77-node-a", "post-restart-77-node-a"]); // the duplicate
    const third = await f.notifier.onRestoreCompleted(ev);
    expect(must(third[0]).outcome).toBe("already_sent");
    expect(f.sent).toHaveLength(2);
  });
});
