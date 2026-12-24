// workspaces-vgjv.2 (Defect B): MessagePump checks backoff/pause schedule before invoking
// the synchronous transcript fallback scan in hookSeatGate.lookup().
//
// Threat line (workspaces-vgjv.2):
//   In scope: a duplicate send or a never-sent message because the lookup was deferred;
//             a backoff that never expires; synchronous full-transcript rescans on every
//             5 s pump tick during backoff/pause on an unchanged transcript.
//   Out of scope: backoff durations.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { HookSeenStore, seatGateFolder, seatGateRoot, transcriptMarkers } from "../src/adapters/hook-seen-store.js";
import { codexSeatGate } from "../src/adapters/codex-seat-gate.js";
import { hookSeatGate } from "../src/adapters/hook-seat-gate.js";
import { seatMarkerKey } from "../src/adapters/seat-gate-marker.js";
import { systemClock } from "../src/adapters/system-clock.js";
import {
  ATTEMPT_BACKOFF_MS,
  MessagePump,
  PUMP_PAUSE_RECHECK_MS,
} from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { HC_HELD_SEND_CAP_MS, TRANSPORT_MARGIN_MS } from "../src/transport-budget.js";
import { messageId, type GateLookupMode, type LastHop, type LastHopResult, type SeatGate, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { MessageObligations, type SeatFate } from "../src/domain/seat-messaging/pump-ports.js";
import { instantOf } from "../src/domain/time-values.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { must } from "./helpers/must.js";

const SEAT = "exec-cos@eztrack";
const T0 = 1_700_000_000_000;

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function userLine(text: string): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    uuid: "u",
    timestamp: "2026-12-08T00:00:00.000Z",
    sessionId: "s",
  });
}

function setupWorld(opts?: {
  obligations?: MessageObligations;
  goesWithoutSpool?: (message: SeatMessage) => boolean;
  onAttempt?: (message: SeatMessage, advance: (ms: number) => void) => LastHopResult | undefined;
  onLookup?: (mode: GateLookupMode | undefined, advance: (ms: number) => void) => void;
}) {
  const home = mkdtempSync(join(tmpdir(), "vgjv2-pump-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const db = createDb(join(home, "test.sqlite"));
  cleanups.push(() => { db.close(); });
  migrate(db, ALL_MIGRATIONS);

  const messages = new MessageStore(db);
  const store = new HookSeenStore(seatGateRoot(home), systemClock);
  const transcript = join(home, "live.jsonl");
  writeFileSync(transcript, `${userLine("initial session activity")}\n`);
  const seatDir = join(seatGateRoot(home), seatGateFolder(SEAT));
  mkdirSync(seatDir, { recursive: true });
  writeFileSync(join(seatDir, "gate.json"), JSON.stringify({ version: 3, transcriptPath: transcript }));

  const fileIncludes = vi.fn((path: string, needle: string) => {
    const found = transcriptMarkers(path);
    if (found === null) return null;
    const key = /^\[openrig-msg (.+)\]$/.exec(needle)?.[1];
    return key !== undefined && found.has(key);
  });

  const baseGate = hookSeatGate({
    store,
    nonceOf: (id) => messages.nonceOf(id),
    transcriptsOf: () => [transcript],
    fileIncludes: (path, needle) => Promise.resolve(fileIncludes(path, needle)),
    clock: systemClock,
  });
  let now = T0;
  const advance = (ms: number) => { now += ms; };
  const gate: SeatGate = {
    version: baseGate.version,
    lookup: async (seat, id, rootId, mode) => {
      opts?.onLookup?.(mode, advance);
      return baseGate.lookup(seat, id, rootId, mode);
    },
  };

  const hopCalls: SeatMessage[] = [];
  let hopResult: LastHopResult = { kind: "sent", delivery: { path: "native" } };
  const hop: LastHop = {
    ...(opts?.goesWithoutSpool ? { goesWithoutSpool: opts.goesWithoutSpool } : {}),
    attempt: (message): Promise<LastHopResult> => {
      hopCalls.push(message);
      const override = opts?.onAttempt?.(message, advance);
      return Promise.resolve(override ?? hopResult);
    },
  };

  let fate: SeatFate = { kind: "live", occupantGeneration: null };
  const returned: { id: string; reason: string }[] = [];

  const pump = new MessagePump({
    store: messages,
    ports: { gateFor: () => gate, hopFor: () => hop },
    directory: { fate: () => fate },
    held: { status: () => "held" },
    senders: {
      returnToSender: (m, reason) => {
        returned.push({ id: m.id, reason });
        return Promise.resolve({ kind: "returned", qitemId: mintQitemId("qitem-ret") });
      },
    },
    obligations: opts?.obligations,
    clock: { now: () => instantOf(new Date(now)) },
    log: () => undefined,
    sleep: nodeSleep,
    timers: nodeTimerPort,
  });

  const writeSeen = (id: string, nonce: string) => {
    const seenDir = join(seatGateRoot(home), seatGateFolder(SEAT), "seen");
    mkdirSync(seenDir, { recursive: true });
    const name = createHash("sha256").update(seatMarkerKey({ id, nonce })).digest("hex");
    writeFileSync(
      join(seenDir, name),
      JSON.stringify({
        id,
        nonce,
        recordedAt: new Date(now).toISOString(),
        via: "hook",
        agentPid: 4242,
        transcriptPath: transcript,
        durable: false,
      }),
    );
  };

  const appendPromptToTranscript = (id: string, nonce: string) => {
    writeFileSync(transcript, `${userLine("initial session activity")}\n${userLine(`ping\n[openrig-msg ${id}:${nonce}]`)}\n`);
  };

  return {
    db,
    messages,
    store,
    gate,
    transcript,
    fileIncludes,
    hopCalls,
    returned,
    pump,
    setNow: (t: number) => { now = t; },
    advance,
    setHopResult: (r: LastHopResult) => { hopResult = r; },
    setFate: (f: SeatFate) => { fate = f; },
    writeSeen,
    appendPromptToTranscript,
    messageState: (id: string) =>
      (db.prepare("SELECT message_state FROM outbox_entries WHERE outbox_id = ?").get(id) as { message_state: string } | undefined)?.message_state,
  };
}

describe("workspaces-vgjv.2: MessagePump defers transcript fallback scan until attempt is due", () => {
  it("RED 3: runs 0 transcript scans on 5 s pump ticks during backoff when seen/ is absent", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-1"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());

    await w.pump.tick();
    expect(w.hopCalls).toHaveLength(1);
    w.fileIncludes.mockClear();

    for (const deltaMs of [5_000, 10_000, 15_000, ATTEMPT_BACKOFF_MS[0] - 1]) {
      w.setNow(T0 + deltaMs);
      await w.pump.tick();
    }

    expect(w.hopCalls).toHaveLength(1);
    expect(w.fileIncludes).toHaveBeenCalledTimes(0);
  });

  it("recognises a prompt that landed via crashed hook during backoff at the next due attempt with 0 duplicate sends", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-2"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());

    await w.pump.tick();
    expect(w.hopCalls).toHaveLength(1);
    const nonce = must(w.messages.nonceOf(messageId("m-2")));
    expect(nonce).not.toBeNull();
    w.fileIncludes.mockClear();

    // Hook crashed: prompt landed in transcript with no seen/ record during backoff.
    w.appendPromptToTranscript("m-2", nonce);
    w.setNow(T0 + 5_000);
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(0);
    expect(w.hopCalls).toHaveLength(1);

    // Backoff expires: authoritative full lookup runs, finds prompt in transcript, settles received, 0 duplicate send.
    w.setNow(T0 + ATTEMPT_BACKOFF_MS[0]);
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.hopCalls).toHaveLength(1);
    expect(w.messageState("m-2")).toBe("received");
  });

  it("delivers once when backoff expires and neither seen/ nor transcript has the prompt, then skips scans during the next backoff", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-3"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());

    await w.pump.tick();
    expect(w.hopCalls).toHaveLength(1);
    w.fileIncludes.mockClear();

    // Backoff 1 expires (2 min): full lookup runs once and retries delivery.
    w.setNow(T0 + ATTEMPT_BACKOFF_MS[0]);
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.hopCalls).toHaveLength(2);
    w.fileIncludes.mockClear();

    // During backoff 2 (5 min): 0 transcript scans until expiry.
    w.setNow(T0 + ATTEMPT_BACKOFF_MS[0] + 60_000);
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(0);
    expect(w.hopCalls).toHaveLength(2);

    // Backoff 2 expires: full lookup runs once and delivers attempt 3.
    w.setNow(T0 + ATTEMPT_BACKOFF_MS[0] + ATTEMPT_BACKOFF_MS[1]);
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.hopCalls).toHaveLength(3);
  });

  it("settles immediately during backoff with 0 transcript scans when the hook writes seen/, advancing the next queued message", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-4a"), seat: SEAT, sender: "verify-sec@eztrack", body: "first", urgency: "routine" }, targetNode.noLocalNode());
    w.messages.accept({ messageClass: "content", id: messageId("m-4b"), seat: SEAT, sender: "verify-sec@eztrack", body: "second", urgency: "routine" }, targetNode.noLocalNode());

    await w.pump.tick();
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-4a"]]);
    const nonce = must(w.messages.nonceOf(messageId("m-4a")));
    w.fileIncludes.mockClear();

    w.writeSeen("m-4a", nonce);
    w.setNow(T0 + 5_000);
    await w.pump.tick();

    expect(w.messageState("m-4a")).toBe("received");
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-4a"], ["m-4b"]]);
    expect(w.fileIncludes).toHaveBeenCalledTimes(0);
  });

  it("skips transcript scans on timer ticks during a pause recheck window, and scans when recheck expires or ask() wakes it", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-5"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());
    await w.pump.tick();
    expect(w.hopCalls).toHaveLength(1);

    // Advance to retry 2, which pauses on busy (sets pauseReason='busy', nextAttemptAtMs = now + PUMP_PAUSE_RECHECK_MS).
    w.setHopResult({ kind: "paused", reason: "busy" });
    w.setNow(T0 + ATTEMPT_BACKOFF_MS[0]);
    await w.pump.tick();
    expect(w.hopCalls).toHaveLength(2);
    w.fileIncludes.mockClear();

    // Timer ticks inside the 15 s pause recheck do 0 transcript scans.
    w.advance(5_000);
    await w.pump.tick();
    w.advance(5_000);
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(0);
    expect(w.hopCalls).toHaveLength(2);

    // Explicit ask() wakes a paused seat -> full lookup runs and retries.
    w.setHopResult({ kind: "sent", delivery: { path: "native" } });
    await w.pump.ask(SEAT);
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.hopCalls).toHaveLength(3);

    // Also verify timer expiry of a pause recheck runs full lookup.
    w.setHopResult({ kind: "paused", reason: "busy" });
    w.advance(ATTEMPT_BACKOFF_MS[1]);
    await w.pump.tick();
    w.fileIncludes.mockClear();
    w.advance(PUMP_PAUSE_RECHECK_MS);
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
  });

  it("runs authoritative transcript lookup before ending or cancelling a message during backoff if seat disappears or obligation ends", async () => {
    const obligations = new MessageObligations();
    let unwanted = false;
    obligations.register("ob-", () => (unwanted ? "obligation_closed" : null));

    const w = setupWorld({ obligations });
    w.messages.accept({ messageClass: "content", id: messageId("ob-1"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());
    await w.pump.tick();
    const nonce = must(w.messages.nonceOf(messageId("ob-1")));
    w.fileIncludes.mockClear();

    // Prompt landed via crashed hook during backoff, and then the obligation closed before backoff expired.
    w.appendPromptToTranscript("ob-1", nonce);
    unwanted = true;
    w.setNow(T0 + 5_000);
    await w.pump.tick();

    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.messageState("ob-1")).toBe("received");
    expect(w.returned).toEqual([]);

    // Same protection when a seat is removed during backoff after a crashed-hook delivery.
    const w2 = setupWorld();
    w2.messages.accept({ messageClass: "content", id: messageId("m-gone"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());
    await w2.pump.tick();
    const nonce2 = must(w2.messages.nonceOf(messageId("m-gone")));
    w2.fileIncludes.mockClear();

    w2.appendPromptToTranscript("m-gone", nonce2);
    w2.setFate({ kind: "removed", reason: "seat removed from rig" });
    w2.setNow(T0 + 5_000);
    await w2.pump.tick();

    expect(w2.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w2.messageState("m-gone")).toBe("received");
    expect(w2.returned).toEqual([]);
  });

  it("direct hookSeatGate.lookup defaults to full transcript fallback, while record_only skips fileIncludes on not_seen and still honours seen/", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-direct"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());
    await w.pump.tick();
    const nonce = must(w.messages.nonceOf(messageId("m-direct")));
    w.appendPromptToTranscript("m-direct", nonce);
    w.fileIncludes.mockClear();

    // record_only skips transcript fallback when seen/ is absent
    expect(await w.gate.lookup(SEAT, messageId("m-direct"), messageId("m-direct"), "record_only")).toEqual({ kind: "not_seen" });
    expect(w.fileIncludes).toHaveBeenCalledTimes(0);

    // default (omitted mode = "full") runs transcript fallback and finds the prompt
    expect(await w.gate.lookup(SEAT, messageId("m-direct"))).toMatchObject({ kind: "seen", record: { id: "m-direct", nonce } });
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);

    // record_only still returns seen immediately when seen/ has the record
    w.writeSeen("m-direct", nonce);
    w.fileIncludes.mockClear();
    expect(await w.gate.lookup(SEAT, messageId("m-direct"), messageId("m-direct"), "record_only")).toMatchObject({ kind: "seen", record: { id: "m-direct", nonce } });
    expect(w.fileIncludes).toHaveBeenCalledTimes(0);
  });

  it("codexSeatGate skips full rollout readFileSync during backoff ticks and finds a crashed-hook prompt at backoff expiry", async () => {
    const home = mkdtempSync(join(tmpdir(), "vgjv2-codex-"));
    cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
    const db = createDb(join(home, "test.sqlite"));
    cleanups.push(() => { db.close(); });
    migrate(db, ALL_MIGRATIONS);

    const messages = new MessageStore(db);
    const store = new HookSeenStore(seatGateRoot(home), systemClock);
    const rollout = join(home, "rollout.jsonl");
    writeFileSync(rollout, `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "boot" }] } })}\n`);
    const seatDir = join(seatGateRoot(home), seatGateFolder(SEAT));
    mkdirSync(seatDir, { recursive: true });
    writeFileSync(join(seatDir, "gate.json"), JSON.stringify({ version: 3, transcriptPath: rollout }));

    const gate = codexSeatGate({
      store,
      nonceOf: (id) => messages.nonceOf(id),
      rolloutPathOf: () => rollout,
      clock: systemClock,
    });
    const hopCalls: SeatMessage[] = [];
    const hop: LastHop = {
      attempt: (message): Promise<LastHopResult> => {
        hopCalls.push(message);
        return Promise.resolve({ kind: "sent", delivery: { path: "hc" } });
      },
    };
    let now = T0;
    const pump = new MessagePump({
      store: messages,
      ports: { gateFor: () => gate, hopFor: () => hop },
      directory: { fate: () => ({ kind: "live", occupantGeneration: null }) },
      held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("qitem-c") }) },
      clock: { now: () => instantOf(new Date(now)) },
      log: () => undefined,
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });

    messages.accept({ messageClass: "content", id: messageId("mc-1"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());
    await pump.tick();
    expect(hopCalls).toHaveLength(1);
    const nonce = must(messages.nonceOf(messageId("mc-1")));

    const fsMod = await import("node:fs");
    const readSpy = vi.spyOn(fsMod.default, "readFileSync");
    for (const deltaMs of [5_000, 10_000, 15_000]) {
      now = T0 + deltaMs;
      await pump.tick();
    }
    const rolloutReadsDuringBackoff = readSpy.mock.calls.filter((c) => String(c[0]) === rollout);
    expect(rolloutReadsDuringBackoff).toHaveLength(0);

    // Crashed hook wrote prompt to Codex rollout with no seen/ record.
    writeFileSync(
      rollout,
      `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `ping\n[openrig-msg mc-1:${nonce}]` }] } })}\n`,
    );
    now = T0 + ATTEMPT_BACKOFF_MS[0];
    await pump.tick();

    const state = (db.prepare("SELECT message_state FROM outbox_entries WHERE outbox_id = ?").get("mc-1") as { message_state: string } | undefined)?.message_state;
    expect(state).toBe("received");
    expect(hopCalls).toHaveLength(1);
  });

  it("F1a (clock crosses nextAttemptAtMs during beforeAttempt urgent delivery): never duplicates m-1 without a full scan", async () => {
    const w = setupWorld({
      goesWithoutSpool: (m) => m.ids.includes(messageId("u-1")),
      onAttempt: (m, advance) => {
        if (m.ids.includes(messageId("u-1"))) advance(10);
        return undefined;
      },
    });
    w.messages.accept({ messageClass: "content", id: messageId("m-1"), seat: SEAT, sender: "verify-sec@eztrack", body: "routine", urgency: "routine" }, targetNode.noLocalNode());
    await w.pump.tick();
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-1"]]);
    const nonce = must(w.messages.nonceOf(messageId("m-1")));
    w.appendPromptToTranscript("m-1", nonce);
    w.messages.accept({ messageClass: "content", id: messageId("u-1"), seat: SEAT, sender: "verify-sec@eztrack", body: "urgent", urgency: "urgent" }, targetNode.noLocalNode());
    w.fileIncludes.mockClear();

    // Start 1 ms before m-1 backoff expires: visit(m-1) chooses record_only, then beforeAttempt delivers u-1 and advances clock past nextAttemptAtMs.
    w.setNow(T0 + ATTEMPT_BACKOFF_MS[0] - 1);
    await w.pump.tick();
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-1"], ["u-1"]]);

    // Next tick starts past nextAttemptAtMs: authoritative full scan settles m-1 as received with 0 duplicate sends.
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-1"], ["u-1"]]);
    expect(w.messageState("m-1")).toBe("received");
  });

  it("F1b (clock crosses nextAttemptAtMs during readGate await): never attempts without a full scan", async () => {
    let crossOnNextRecordOnly = false;
    const w = setupWorld({
      onLookup: (mode, advance) => {
        if (crossOnNextRecordOnly && mode === "record_only") {
          crossOnNextRecordOnly = false;
          advance(10);
        }
      },
    });
    w.messages.accept({ messageClass: "content", id: messageId("m-1b"), seat: SEAT, sender: "verify-sec@eztrack", body: "routine", urgency: "routine" }, targetNode.noLocalNode());
    await w.pump.tick();
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-1b"]]);
    const nonce = must(w.messages.nonceOf(messageId("m-1b")));
    w.appendPromptToTranscript("m-1b", nonce);
    w.fileIncludes.mockClear();

    w.setNow(T0 + ATTEMPT_BACKOFF_MS[0] - 1);
    crossOnNextRecordOnly = true;
    await w.pump.tick();
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-1b"]]);

    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.hopCalls.map((c) => c.ids)).toEqual([["m-1b"]]);
    expect(w.messageState("m-1b")).toBe("received");
  });

  it("F2 (clock crosses bounded-unknown expiry during readGate await): never expires terminal without a full scan", async () => {
    let crossOnNextRecordOnly = false;
    const w = setupWorld({
      goesWithoutSpool: () => true,
      onLookup: (mode, advance) => {
        if (crossOnNextRecordOnly && mode === "record_only") {
          crossOnNextRecordOnly = false;
          advance(10);
        }
      },
    });
    w.messages.accept({ messageClass: "content", id: messageId("u-bound"), seat: SEAT, sender: "verify-sec@eztrack", body: "urgent", urgency: "urgent" }, targetNode.noLocalNode());
    w.setHopResult({ kind: "refused", reason: "delivery_outcome_unknown" });
    await w.pump.tick();
    const nonce = must(w.messages.nonceOf(messageId("u-bound")));
    w.appendPromptToTranscript("u-bound", nonce);
    w.fileIncludes.mockClear();

    // Start 1 ms before bounded expiry: readGate runs record_only and clock crosses nextAttemptAtMs mid-visit.
    w.setNow(T0 + HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS - 1);
    crossOnNextRecordOnly = true;
    await w.pump.tick();

    const midRow = w.db.prepare("SELECT delivery_state AS deliveryState, message_state AS messageState, ack_detail AS ackDetail FROM outbox_entries WHERE outbox_id = 'u-bound'").get() as {
      deliveryState: string;
      messageState: string | null;
      ackDetail: string | null;
    };
    expect(midRow.ackDetail).toBeNull();
    expect(midRow.messageState).toBe("attempting");

    // Next tick starts past expiry: authoritative full lookup finds the prompt on transcript and marks received instead of expiring indeterminate.
    await w.pump.tick();
    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.messageState("u-bound")).toBe("received");
    const endRow = w.db.prepare("SELECT delivery_state AS deliveryState, ack_detail AS ackDetail FROM outbox_entries WHERE outbox_id = 'u-bound'").get() as {
      deliveryState: string;
      ackDetail: string | null;
    };
    expect(endRow.deliveryState).toBe("delivered");
    expect(endRow.ackDetail).toBeNull();
  });
});
