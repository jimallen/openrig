// workspaces-vgjv.1 (Defect A): reconcileSeen skips durable-only historical transcripts
// and enforces fail-closed seen/ retention.
//
// Threat line (workspaces-vgjv.1):
//   In scope: a message re-sent or lost because a seen record was pruned or skipped;
//             a non-durable record never promoted; a scan skipped for a transcript that
//             is still live.
//   Out of scope: the transcript format itself, Claude/Codex internals.

import { afterEach, describe, expect, it, vi } from "vitest";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import {
  HookSeenStore,
  nativeSeatGate,
  reconcileSeen,
  SEEN_RETENTION_MS,
  seatGateFolder,
  seatGateRoot,
  transcriptMarkers,
  type SeenRecord,
} from "../src/adapters/hook-seen-store.js";
import { reconcileCodexSeatGate } from "../src/adapters/codex-seat-gate.js";
import { seatMarkerKey } from "../src/adapters/seat-gate-marker.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf } from "../src/domain/time-values.js";
import { isSeenRecordPrunable } from "../src/domain/seat-messaging/seen-retention.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { resumedThread } from "./helpers/resumed-thread.js";

const SEAT = "exec-cos@eztrack";
const NONCE = "aaaaaaaaaaaaaaaa";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "vgjv1-seen-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function writeSeenRecord(home: string, seat: string, record: SeenRecord): string {
  const seenDir = join(seatGateRoot(home), seatGateFolder(seat), "seen");
  mkdirSync(seenDir, { recursive: true });
  const name = createHash("sha256").update(seatMarkerKey(record)).digest("hex");
  const filePath = join(seenDir, name);
  writeFileSync(filePath, JSON.stringify(record));
  return filePath;
}

function claudeUserLine(text: string): string {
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

function codexUserLine(text: string): string {
  return JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });
}

describe("workspaces-vgjv.1: reconcileSeen skips durable-only historical transcripts", () => {
  it("CONTROL: scans a transcript holding a non-durable record and promotes it to durable:true", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), systemClock);
    const pendingTranscript = join(home, "pending.jsonl");
    writeFileSync(pendingTranscript, `${claudeUserLine(`hi\n[openrig-msg m-pending:${NONCE}]`)}\n`);
    writeSeenRecord(home, SEAT, {
      id: "m-pending",
      nonce: NONCE,
      recordedAt: "2026-12-08T09:00:00.000Z",
      via: "hook",
      agentPid: 999_999,
      transcriptPath: pendingTranscript,
      durable: false,
    });

    const scanned: string[] = [];
    reconcileSeen({
      store,
      seat: SEAT,
      transcripts: [],
      processAlive: () => false,
      markers: (path) => {
        scanned.push(path);
        return transcriptMarkers(path);
      },
    });

    expect(scanned).toEqual([pendingTranscript]);
    const after = store.read(SEAT, { id: "m-pending", nonce: NONCE });
    expect(after.kind).toBe("seen");
    if (after.kind === "seen") expect(after.record.durable).toBe(true);
  });

  it("RED 1: does NOT re-scan historical transcripts whose seen records are all durable:true, while still scanning the live transcript", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), systemClock);
    const currentTranscript = join(home, "current.jsonl");
    writeFileSync(currentTranscript, `${claudeUserLine(`live crashed hook\n[openrig-msg live-crash:${NONCE}]`)}\n`);

    const historicalPaths = [1, 2, 3].map((i) => {
      const p = join(home, `historical-${String(i)}.jsonl`);
      writeFileSync(p, `${claudeUserLine(`old ${String(i)}\n[openrig-msg old-${String(i)}:${NONCE}]`)}\n`);
      writeSeenRecord(home, SEAT, {
        id: `old-${String(i)}`,
        nonce: NONCE,
        recordedAt: `2026-12-0${String(i)}T00:00:00.000Z`,
        via: "hook",
        agentPid: 1000 + i,
        transcriptPath: p,
        durable: true,
      });
      return p;
    });

    const scanned: string[] = [];
    const result = reconcileSeen({
      store,
      seat: SEAT,
      transcripts: [currentTranscript],
      processAlive: () => true,
      markers: (path) => {
        scanned.push(path);
        return transcriptMarkers(path);
      },
    });

    expect(scanned).toEqual([currentTranscript]);
    for (const oldPath of historicalPaths) {
      expect(scanned).not.toContain(oldPath);
    }
    expect(result.received).toEqual([{ id: "live-crash", nonce: NONCE }]);
  });

  it("RED 2: nativeSeatGate.reconcile (boot & SessionStart fs path) never openSyncs historical durable-only transcripts", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), systemClock);
    const currentTranscript = join(home, "current.jsonl");
    writeFileSync(currentTranscript, `${claudeUserLine("current")}\n`);

    const historicalPaths = [1, 2, 3].map((i) => {
      const p = join(home, `boot-old-${String(i)}.jsonl`);
      writeFileSync(p, `${claudeUserLine(`old ${String(i)}`)}\n`);
      writeSeenRecord(home, SEAT, {
        id: `boot-old-${String(i)}`,
        nonce: NONCE,
        recordedAt: `2026-12-0${String(i)}T00:00:00.000Z`,
        via: "hook",
        agentPid: 2000 + i,
        transcriptPath: p,
        durable: true,
      });
      return p;
    });

    const openSpy = vi.spyOn(fs, "openSync");
    const gate = nativeSeatGate(store, () => true);
    gate.reconcile(SEAT, [currentTranscript]);

    const openedHistorical = openSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((p) => historicalPaths.includes(p));
    expect(openedHistorical).toEqual([]);
  });

  it("RED 3 (Codex restart): reconcileCodexSeatGate never reads historical durable-only rollouts while still scanning the current rollout", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), systemClock);
    const currentRollout = join(home, "rollout-current.jsonl");
    writeFileSync(currentRollout, `${codexUserLine("current")}\n`);

    const oldRollouts = [1, 2].map((i) => {
      const p = join(home, `rollout-old-${String(i)}.jsonl`);
      writeFileSync(p, `${codexUserLine(`old ${String(i)}\n[openrig-msg cx-${String(i)}:${NONCE}]`)}\n`);
      writeSeenRecord(home, SEAT, {
        id: `cx-${String(i)}`,
        nonce: NONCE,
        recordedAt: `2026-12-0${String(i)}T00:00:00.000Z`,
        via: "hook",
        agentPid: null,
        transcriptPath: p,
        durable: true,
      });
      return p;
    });

    const readSpy = vi.spyOn(fs, "readFileSync");
    reconcileCodexSeatGate(store, SEAT, resumedThread(currentRollout));

    const readOld = readSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((p) => oldRollouts.includes(p));
    expect(readOld).toEqual([]);
  });
});

describe("workspaces-vgjv.1: fail-closed seen/ retention policy", () => {
  const NOW_MS = Date.parse("2026-12-08T12:00:00.000Z");
  const EXPIRED_ISO = new Date(NOW_MS - SEEN_RETENTION_MS - 1_000).toISOString();
  const FRESH_ISO = new Date(NOW_MS - SEEN_RETENTION_MS + 1_000).toISOString();

  it("R1: prunes an expired durable record on a retired transcript when no open message exists", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), { now: () => instantOf(new Date(NOW_MS)) });
    const current = join(home, "current.jsonl");
    const retired = join(home, "retired.jsonl");
    writeFileSync(current, `${claudeUserLine("active")}\n`);
    writeFileSync(retired, `${claudeUserLine("retired")}\n`);

    const file = writeSeenRecord(home, SEAT, {
      id: "m-expired",
      nonce: NONCE,
      recordedAt: EXPIRED_ISO,
      via: "hook",
      agentPid: 100,
      transcriptPath: retired,
      durable: true,
    });

    const result = reconcileSeen({
      store,
      seat: SEAT,
      transcripts: [current],
      processAlive: () => true,
      retention: { isMessageOpen: () => false },
    });

    expect(result.pruned).toEqual([{ id: "m-expired", nonce: NONCE }]);
    expect(existsSync(file)).toBe(false);
    expect(store.read(SEAT, { id: "m-expired", nonce: NONCE })).toEqual({ kind: "not_seen" });
  });

  it("R2-R4: never prunes non-durable, underage, invalid-timestamp, active-transcript, declared-transcript, or live-present records", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), { now: () => instantOf(new Date(NOW_MS)) });
    const current = join(home, "current.jsonl");
    const declared = join(home, "declared.jsonl");
    const retired = join(home, "retired.jsonl");
    writeFileSync(current, `${claudeUserLine(`still live\n[openrig-msg m-present:${NONCE}]`)}\n`);
    writeFileSync(declared, `${claudeUserLine("declared")}\n`);
    writeFileSync(retired, `${claudeUserLine("retired")}\n`);

    const seatDir = join(seatGateRoot(home), seatGateFolder(SEAT));
    mkdirSync(seatDir, { recursive: true });
    writeFileSync(join(seatDir, "gate.json"), JSON.stringify({ version: 3, transcriptPath: declared }));

    const keptFiles = [
      // Non-durable (alive pid so reconcile does not clear it)
      writeSeenRecord(home, SEAT, { id: "m-nondurable", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: false }),
      // Underage by 1 second
      writeSeenRecord(home, SEAT, { id: "m-underage", nonce: NONCE, recordedAt: FRESH_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: true }),
      // Invalid recordedAt
      writeSeenRecord(home, SEAT, { id: "m-bad-date", nonce: NONCE, recordedAt: "not-a-timestamp", via: "hook", agentPid: 100, transcriptPath: retired, durable: true }),
      // Future recordedAt
      writeSeenRecord(home, SEAT, { id: "m-future", nonce: NONCE, recordedAt: new Date(NOW_MS + 60_000).toISOString(), via: "hook", agentPid: 100, transcriptPath: retired, durable: true }),
      // On active input.transcripts
      writeSeenRecord(home, SEAT, { id: "m-active", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: current, durable: true }),
      // On gate.json declaredTranscript
      writeSeenRecord(home, SEAT, { id: "m-declared", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: declared, durable: true }),
      // transcriptPath is null, but marker is present in live current.jsonl
      writeSeenRecord(home, SEAT, { id: "m-present", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "transcript", agentPid: null, transcriptPath: null, durable: true }),
    ];

    const result = reconcileSeen({
      store,
      seat: SEAT,
      transcripts: [current],
      processAlive: () => true,
      retention: { isMessageOpen: () => false },
    });

    expect(result.pruned).toEqual([]);
    for (const file of keptFiles) {
      expect(existsSync(file), `expected protected seen record ${file} to survive`).toBe(true);
    }
  });

  it("R5-R7: fails closed on open message, open parent of numbered part, throwing predicate, omitted retention, incomplete scan, and malformed files", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), { now: () => instantOf(new Date(NOW_MS)) });
    const current = join(home, "current.jsonl");
    const retired = join(home, "retired.jsonl");
    writeFileSync(current, `${claudeUserLine("active")}\n`);

    const openFile = writeSeenRecord(home, SEAT, { id: "m-open", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: true });
    const partFile = writeSeenRecord(home, SEAT, { id: "m-long.part2of3", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: true });
    const eligibleFile = writeSeenRecord(home, SEAT, { id: "m-safe", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: true });
    const seenDir = join(seatGateRoot(home), seatGateFolder(SEAT), "seen");
    const malformedFile = join(seenDir, "f".repeat(64));
    writeFileSync(malformedFile, "{not json");
    const strayFile = join(seenDir, "notes.txt");
    writeFileSync(strayFile, "keep");

    // Omitted retention -> 0 pruned and result.pruned is undefined
    const noRetention = reconcileSeen({ store, seat: SEAT, transcripts: [current], processAlive: () => true });
    expect(noRetention.pruned).toBeUndefined();
    expect(existsSync(eligibleFile)).toBe(true);

    // Incomplete scan (live transcript unreadable) -> fails closed, 0 pruned
    const incomplete = reconcileSeen({
      store,
      seat: SEAT,
      transcripts: [current],
      processAlive: () => true,
      markers: () => null,
      retention: { isMessageOpen: () => false },
    });
    expect(incomplete.pruned).toEqual([]);
    expect(existsSync(eligibleFile)).toBe(true);

    // Throwing isMessageOpen -> fails closed, 0 pruned
    const throwing = reconcileSeen({
      store,
      seat: SEAT,
      transcripts: [current],
      processAlive: () => true,
      retention: { isMessageOpen: () => { throw new Error("db unavailable"); } },
    });
    expect(throwing.pruned).toEqual([]);
    expect(existsSync(eligibleFile)).toBe(true);

    // Negative / NaN retentionMs -> fails closed
    expect(isSeenRecordPrunable(
      { id: "m-safe", nonce: NONCE, recordedAt: EXPIRED_ISO, durable: true, transcriptPath: retired },
      { nowMs: NOW_MS, retentionMs: -1, activeTranscripts: new Set(), presentKeys: new Set(), isMessageOpen: () => false },
    )).toBe(false);

    // Open whole message & open parent of numbered part are kept; only m-safe is pruned; malformed/stray untouched.
    const openIds = new Set(["m-open", "m-long"]);
    const selective = reconcileSeen({
      store,
      seat: SEAT,
      transcripts: [current],
      processAlive: () => true,
      retention: { isMessageOpen: (id) => openIds.has(id) },
    });
    expect(selective.pruned).toEqual([{ id: "m-safe", nonce: NONCE }]);
    expect(existsSync(openFile)).toBe(true);
    expect(existsSync(partFile)).toBe(true);
    expect(existsSync(malformedFile)).toBe(true);
    expect(existsSync(strayFile)).toBe(true);
    expect(existsSync(eligibleFile)).toBe(false);
  });

  it("R8: SQLite OutboxHandler.hasOpenMessage protects open/unsettled rows and fails closed when outbox_entries is absent", () => {
    const home = tempHome();
    const emptyDb = createDb(join(home, "empty.sqlite"));
    cleanups.push(() => { emptyDb.close(); });
    expect(new OutboxHandler(emptyDb).hasOpenMessage("anything")).toBe(true);

    const db = createDb(join(home, "openrig.sqlite"));
    cleanups.push(() => { db.close(); });
    migrate(db, ALL_MIGRATIONS);
    const outbox = new OutboxHandler(db);
    const messages = new MessageStore(db);

    // Open pump message (accepted)
    messages.accept({ messageClass: "content", id: messageId("m-pump-open"), seat: SEAT, sender: "verify-sec@eztrack", body: "open", urgency: "routine" }, targetNode.noLocalNode());
    expect(outbox.hasOpenMessage("m-pump-open")).toBe(true);

    // Delivered terminal row
    outbox.record({ messageClass: "content", outboxId: "m-delivered", senderSession: "verify-sec@eztrack", destinationSession: SEAT, body: "done" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET delivery_state = 'delivered', message_state = 'received' WHERE outbox_id = 'm-delivered'").run();
    expect(outbox.hasOpenMessage("m-delivered")).toBe(false);

    // Retained (guard-held) row
    outbox.retain({ messageClass: "content", outboxId: "m-retained", senderSession: "verify-sec@eztrack", destinationSession: SEAT, body: "held" }, { nodeId: mintNodeId("n1"), session: SEAT, occupant: "g1", pane: null });
    expect(outbox.hasOpenMessage("m-retained")).toBe(true);

    // Unsettled hc indeterminate row
    outbox.record({ messageClass: "content", outboxId: "m-hc-unsettled", senderSession: "verify-sec@eztrack", destinationSession: SEAT, body: "hc" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET delivery_state = 'indeterminate', delivery_path = 'hc', ack_evidence = 'waiting_on_person' WHERE outbox_id = 'm-hc-unsettled'").run();
    expect(outbox.hasOpenMessage("m-hc-unsettled")).toBe(true);

    // Absent row (already purged or never in outbox)
    expect(outbox.hasOpenMessage("m-absent")).toBe(false);

    // End-to-end nativeSeatGate with real SQLite retention wiring
    const store = new HookSeenStore(seatGateRoot(home), { now: () => instantOf(new Date(NOW_MS)) });
    const current = join(home, "current.jsonl");
    const retired = join(home, "retired.jsonl");
    writeFileSync(current, `${claudeUserLine("active")}\n`);

    const openSeen = writeSeenRecord(home, SEAT, { id: "m-pump-open", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: true });
    const partSeen = writeSeenRecord(home, SEAT, { id: "m-pump-open.part1of2", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: true });
    const deliveredSeen = writeSeenRecord(home, SEAT, { id: "m-delivered", nonce: NONCE, recordedAt: EXPIRED_ISO, via: "hook", agentPid: 100, transcriptPath: retired, durable: true });

    const gate = nativeSeatGate(store, () => true, { isMessageOpen: (id) => outbox.hasOpenMessage(id) });
    gate.reconcile(SEAT, [current]);

    expect(existsSync(openSeen)).toBe(true);
    expect(existsSync(partSeen)).toBe(true);
    expect(existsSync(deliveredSeen)).toBe(false);
  });

  it("N1a: prunes expired durable settled record when gate.json is absent (ENOENT) with [null] transcripts", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), { now: () => instantOf(new Date(NOW_MS)) });
    const oldRollout = join(home, "old-rollout.jsonl");
    const seenFile = writeSeenRecord(home, SEAT, {
      id: "m-enoent-gate",
      nonce: NONCE,
      recordedAt: EXPIRED_ISO,
      via: "hook",
      agentPid: null,
      transcriptPath: oldRollout,
      durable: true,
    });
    // No gate.json exists (ENOENT): absent declaredTranscript permits pruning.
    const res = reconcileCodexSeatGate(store, SEAT, null, { isMessageOpen: () => false });
    expect(res.pruned).toEqual([{ id: "m-enoent-gate", nonce: NONCE }]);
    expect(existsSync(seenFile)).toBe(false);
  });

  it("N1b: fails closed (0 pruned) when gate.json is corrupt JSON with [null] transcripts", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), { now: () => instantOf(new Date(NOW_MS)) });
    const declaredRollout = join(home, "declared-rollout.jsonl");
    const seatDir = join(seatGateRoot(home), seatGateFolder(SEAT));
    mkdirSync(seatDir, { recursive: true });
    writeFileSync(join(seatDir, "gate.json"), "{corrupt-json");
    const seenFile = writeSeenRecord(home, SEAT, {
      id: "m-corrupt-gate",
      nonce: NONCE,
      recordedAt: EXPIRED_ISO,
      via: "hook",
      agentPid: null,
      transcriptPath: declaredRollout,
      durable: true,
    });

    const res = reconcileCodexSeatGate(store, SEAT, null, { isMessageOpen: () => false });
    expect(res.pruned).toEqual([]);
    expect(existsSync(seenFile)).toBe(true);
  });

  it("N1c: fails closed (0 pruned) when gate.json is unreadable (EISDIR) with [null] transcripts", () => {
    const home = tempHome();
    const store = new HookSeenStore(seatGateRoot(home), { now: () => instantOf(new Date(NOW_MS)) });
    const declaredRollout = join(home, "declared-rollout.jsonl");
    const seatDir = join(seatGateRoot(home), seatGateFolder(SEAT));
    mkdirSync(join(seatDir, "gate.json"), { recursive: true });
    const seenFile = writeSeenRecord(home, SEAT, {
      id: "m-unreadable-gate",
      nonce: NONCE,
      recordedAt: EXPIRED_ISO,
      via: "hook",
      agentPid: null,
      transcriptPath: declaredRollout,
      durable: true,
    });

    const res = reconcileCodexSeatGate(store, SEAT, null, { isMessageOpen: () => false });
    expect(res.pruned).toEqual([]);
    expect(existsSync(seenFile)).toBe(true);
  });
});
