import { requirePresent } from "./helpers/require-present.js";
// 39r49 row L358 (mutant M11_DROP_CONFIRM_ON_GONE): a seat removed from a live rig ends its open messages at once,
// but while a message is in backoff the pump must first run one authoritative transcript lookup, so a prompt that
// landed through a crashed hook is recorded as received and never returned to its sender as undeliverable.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { HookSeenStore, seatGateFolder, seatGateRoot, transcriptMarkers } from "../src/adapters/hook-seen-store.js";
import { hookSeatGate } from "../src/adapters/hook-seat-gate.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { messageId, type LastHop, type LastHopResult } from "../src/domain/seat-messaging/ports.js";
import type { SeatFate } from "../src/domain/seat-messaging/pump-ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";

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

function setupWorld() {
  const home = mkdtempSync(join(tmpdir(), "39r49-l358-"));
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
  const gate = hookSeatGate({
    store,
    nonceOf: (id) => messages.nonceOf(id),
    transcriptsOf: () => [transcript],
    fileIncludes: (path, needle) => Promise.resolve(fileIncludes(path, needle)),
    clock: systemClock,
  });

  let now = T0;
  const hopCalls: true[] = [];
  const hopResult: LastHopResult = { kind: "sent", delivery: { path: "native" } };
  const hop: LastHop = {
    attempt: (): Promise<LastHopResult> => {
      hopCalls.push(true);
      return Promise.resolve(hopResult);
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
    clock: { now: () => instantOf(new Date(now)) },
    log: () => undefined,
    sleep: nodeSleep,
    timers: nodeTimerPort,
  });

  return {
    messages,
    transcript,
    fileIncludes,
    hopCalls,
    returned,
    pump,
    setNow: (t: number) => { now = t; },
    setFate: (f: SeatFate) => { fate = f; },
    messageState: (id: string) =>
      (db.prepare("SELECT message_state FROM outbox_entries WHERE outbox_id = ?").get(id) as { message_state: string } | undefined)?.message_state,
  };
}

describe("39r49 L358: a message to a seat removed from its rig confirms the transcript before ending during backoff", () => {
  it("records a prompt that landed via a crashed hook as received (one authoritative lookup) and returns nothing to the sender", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-removed"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());
    await w.pump.tick();
    expect(w.hopCalls).toHaveLength(1);
    const nonce = requirePresent(w.messages.nonceOf(messageId("m-removed")));
    w.fileIncludes.mockClear();

    // The prompt reached the transcript with no seen/ record; then the seat is removed from the live rig during backoff.
    writeFileSync(w.transcript, `${userLine("initial session activity")}\n${userLine(`ping\n[openrig-msg m-removed:${nonce}]`)}\n`);
    w.setFate({ kind: "gone", reason: "seat exec-cos was removed from rig eztrack", removedFromRig: "eztrack" });
    w.setNow(T0 + 5_000);
    await w.pump.tick();

    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.messageState("m-removed")).toBe("received");
    expect(w.returned).toEqual([]);
  });

  it("control: with no prompt in the transcript the removed-seat message still ends at once with the removed-seat reason", async () => {
    const w = setupWorld();
    w.messages.accept({ messageClass: "content", id: messageId("m-absent"), seat: SEAT, sender: "verify-sec@eztrack", body: "ping", urgency: "routine" }, targetNode.noLocalNode());
    await w.pump.tick();
    w.fileIncludes.mockClear();

    const reason = "seat exec-cos was removed from rig eztrack";
    w.setFate({ kind: "gone", reason, removedFromRig: "eztrack" });
    w.setNow(T0 + 5_000);
    await w.pump.tick();

    expect(w.fileIncludes).toHaveBeenCalledTimes(1);
    expect(w.messageState("m-absent")).not.toBe("received");
    expect(w.returned.map((r) => r.id)).toEqual(["m-absent"]);
    expect(w.returned[0]?.reason).toContain(reason);
  });
});
