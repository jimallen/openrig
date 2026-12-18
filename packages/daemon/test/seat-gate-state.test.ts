import { instantOf, type Clock } from "../src/domain/time-values.js";
// workspaces-pocg.40 (F621 / Q607): pure domain seat-gate exactly-once state machine tests (in-memory fake store, zero I/O)
// plus contract parity against file-backed SeatGateStore.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  admitGateIntent,
  clearGateIntent,
  emptySeatGateState,
  findOpenGateIntentByTextSha,
  gateMarkerSeenAt,
  isGateEntryComplete,
  isGateMarkerInFlight,
  markGateIntentSeen,
  replayGateEntries,
  retiredGateMarkerSeenAt,
  SeatGate,
  type GateJournalRecord,
  type GateLogEntry,
  type SeatGateJournal,
} from "../src/domain/seat-messaging/seat-gate-state.js";
import {
  parseGateSessionTarget,
  parseSessionFileOffset,
  ZERO_SESSION_FILE_OFFSET,
} from "../src/domain/seat-messaging/seat-gate-custody.js";
import type { SeatMarker } from "../src/domain/seat-gate-marker.js";
import { gateLogInFlight, gateLogRecord, gateTextSha, retiredGateLogRecord, seatGateLogPath, SeatGateStore } from "../src/adapters/seat-gate-store.js";
import { must } from "./helpers/must.js";

const M: SeatMarker = { id: "m1", nonce: "0123456789abcdef" };
const N: SeatMarker = { id: "m2", nonce: "fedcba9876543210" };
const M_OTHER_NONCE: SeatMarker = { id: "m1", nonce: "aaaaaaaaaaaaaaaa" };

function journalRecordToLogEntry(record: GateJournalRecord): GateLogEntry {
  if (record.op === "intent") {
    return {
      op: "intent",
      at: record.at,
      markers: record.markers,
      textSha: record.textSha,
      sessionTarget: parseGateSessionTarget(record.sessionFile, record.sessionOffset),
    };
  }
  return { op: record.op, markers: record.markers, via: record.via, at: record.at };
}

const gateClock = (read: () => string): Clock => ({ now: () => instantOf(new Date(read())) });

class InMemoryGateJournal implements SeatGateJournal {
  readonly records: GateJournalRecord[] = [];
  failNextAppend = false;

  append(record: GateJournalRecord): void {
    if (this.failNextAppend) {
      this.failNextAppend = false;
      throw new Error("injected append failure");
    }
    this.records.push(record);
  }

  replay(): GateLogEntry[] {
    return this.records.map(journalRecordToLogEntry);
  }
}

describe("SeatGate domain exactly-once state machine (F621 / Q607, in-memory fake)", () => {
  it("refuses a second delivery while in flight and after seen; another nonce is admitted", () => {
    const journal = new InMemoryGateJournal();
    let tick = 0;
    const now = () => `2026-12-15T12:00:0${String(tick++)}Z`;
    const gate = new SeatGate(journal, emptySeatGateState(), gateClock(now));

    // First delivery admitted by domain.
    const intent = gate.admit([M], "sha-hello", null, ZERO_SESSION_FILE_OFFSET);
    expect(intent).not.toBeNull();
    expect(journal.records).toHaveLength(1);
    expect(journal.records[0]?.op).toBe("intent");
    expect(isGateMarkerInFlight(gate.snapshot(), M)).toBe(true);

    // Second delivery while in flight is refused by the domain (nothing appended).
    expect(gate.admit([M], "sha-hello", null, ZERO_SESSION_FILE_OFFSET)).toBeNull();
    expect(journal.records).toHaveLength(1);

    // Mark seen -> state transitions to seen, open intents empty.
    gate.seen(must(intent), "message_start");
    expect(gate.open).toEqual([]);
    expect(journal.records).toHaveLength(2);
    expect(journal.records[1]).toMatchObject({ op: "seen", via: "message_start", markers: [M] });
    expect(isGateMarkerInFlight(gate.snapshot(), M)).toBe(false);
    expect(gateMarkerSeenAt(gate.snapshot(), M)).toEqual({ at: "2026-12-15T12:00:01.000Z" });

    // Second delivery after seen is refused by the domain.
    expect(gate.admit([M], "sha-hello", null, ZERO_SESSION_FILE_OFFSET)).toBeNull();
    expect(journal.records).toHaveLength(2);

    // Replaying the fake journal into a fresh domain gate keeps refusing repeats.
    const reopened = SeatGate.fromEntries(journal, journal.replay(), gateClock(now));
    expect(reopened.open).toEqual([]);
    expect(reopened.admit([M], "sha-hello", null, ZERO_SESSION_FILE_OFFSET)).toBeNull();
    expect(reopened.admit([M_OTHER_NONCE], "sha-hello", null, ZERO_SESSION_FILE_OFFSET)).not.toBeNull();
  });

  it("a wake group passes when any marker is unseen and admits only the unseen markers", () => {
    const journal = new InMemoryGateJournal();
    const gate = new SeatGate(journal, emptySeatGateState(), gateClock(() => "2026-12-15T12:00:00Z"));

    const first = must(gate.admit([M], "sha-x", null, ZERO_SESSION_FILE_OFFSET));
    gate.seen(first, "handled");
    const groupIntent = gate.admit([M, N], "sha-x", null, ZERO_SESSION_FILE_OFFSET);
    expect(groupIntent).not.toBeNull();
    expect(must(groupIntent).markers).toEqual([N]);
    expect(journal.records[2]).toMatchObject({ op: "intent", markers: [N] });
  });

  it("clear removes active markers so a resend passes, and retired lookup respects a later clear", () => {
    const journal = new InMemoryGateJournal();
    const gate = new SeatGate(journal, emptySeatGateState(), gateClock(() => "2026-12-15T12:00:00Z"));

    const intent = must(gate.admit([M], "sha-x", null, ZERO_SESSION_FILE_OFFSET));
    gate.clear(intent, "refused");
    expect(gate.open).toEqual([]);
    expect(isGateMarkerInFlight(gate.snapshot(), M)).toBe(false);

    const reopened = SeatGate.fromEntries(journal, journal.replay(), gateClock(() => "2026-12-15T12:00:01Z"));
    expect(reopened.admit([M], "sha-x", null, ZERO_SESSION_FILE_OFFSET)).not.toBeNull();

    // Seen followed by a later clear: retiredGateMarkerSeenAt returns null while historical gateMarkerSeenAt retains the timestamp.
    const replayed = replayGateEntries([
      { op: "intent", at: "2026-12-15T12:00:00Z", markers: [M], textSha: "sha-x", sessionTarget: { kind: "none" } },
      { op: "seen", at: "2026-12-15T12:00:01Z", markers: [M], via: "handled" },
      { op: "cleared", at: "2026-12-15T12:00:02Z", markers: [M], via: "manual" },
    ]);
    expect(gateMarkerSeenAt(replayed, M)).toEqual({ at: "2026-12-15T12:00:01Z" });
    expect(retiredGateMarkerSeenAt(replayed, M)).toBeNull();
  });

  it("seenByTextSha settles only the oldest matching open intent, and unknown intents are no-ops", () => {
    const journal = new InMemoryGateJournal();
    const gate = new SeatGate(journal, emptySeatGateState(), gateClock(() => "2026-12-15T12:00:00Z"));

    const first = must(gate.admit([M], "sha-same", null, ZERO_SESSION_FILE_OFFSET));
    const second = must(gate.admit([N], "sha-same", null, ZERO_SESSION_FILE_OFFSET));
    expect(findOpenGateIntentByTextSha(gate.snapshot(), "sha-same")).toBe(first);

    gate.seenByTextSha("sha-same", "message_start");
    expect(gate.open).toEqual([second]);
    expect(gateMarkerSeenAt(gate.snapshot(), M)).not.toBeNull();
    expect(isGateMarkerInFlight(gate.snapshot(), N)).toBe(true);

    // Re-marking an already closed intent is a no-op (no duplicate seen record).
    const beforeCount = journal.records.length;
    gate.seen(first, "duplicate");
    gate.clear(first, "duplicate");
    expect(journal.records).toHaveLength(beforeCount);
  });

  it("preserves append-failure custody: admit leaves state unchanged on failure; seen advances state before append", () => {
    const journal = new InMemoryGateJournal();
    const gate = new SeatGate(journal, emptySeatGateState(), gateClock(() => "2026-12-15T12:00:00Z"));

    journal.failNextAppend = true;
    expect(() => gate.admit([M], "sha-fail", null, ZERO_SESSION_FILE_OFFSET)).toThrow("injected append failure");
    expect(gate.open).toEqual([]);
    expect(isGateMarkerInFlight(gate.snapshot(), M)).toBe(false);

    // After recovery, admit succeeds.
    const intent = must(gate.admit([M], "sha-ok", null, ZERO_SESSION_FILE_OFFSET));
    journal.failNextAppend = true;
    expect(() => { gate.seen(intent, "message_start"); }).toThrow("injected append failure");
    // In-memory state already moved to seen so repeats stay refused even after append failure.
    expect(gate.open).toEqual([]);
    expect(gate.admit([M], "sha-ok", null, ZERO_SESSION_FILE_OFFSET)).toBeNull();
  });

  it("reconciles open intents against an in-memory session reader without filesystem access", () => {
    const journal = new InMemoryGateJournal();
    const gate = new SeatGate(journal, emptySeatGateState(), gateClock(() => "2026-12-15T12:00:00Z"));
    const offset = must(parseSessionFileOffset(128));
    gate.admit([M], "sha-landed", "/mem/session.jsonl", offset);
    gate.admit([N], "sha-missing", "/mem/session.jsonl", offset);

    const reopened = SeatGate.fromEntries(journal, journal.replay(), gateClock(() => "2026-12-15T12:00:05Z"));
    const unsettled = reopened.reconcile((file, readOffset) => {
      expect(file).toBe("/mem/session.jsonl");
      expect(readOffset).toBe(offset);
      return ["sha-landed"];
    });

    expect(unsettled).toBe(0);
    expect(reopened.open).toEqual([]);
    expect(reopened.admit([M], "sha-landed", "/mem/session.jsonl", offset)).toBeNull();
    expect(reopened.admit([N], "sha-missing", "/mem/session.jsonl", offset)).not.toBeNull();
  });

  it("pure transition functions reject malformed entries for retired completeness", () => {
    expect(isGateEntryComplete({ op: "intent", at: "2026-12-15T12:00:00Z", markers: [M], textSha: "sha", sessionTarget: { kind: "none" } })).toBe(true);
    expect(isGateEntryComplete({ op: "intent", at: 123, markers: [M], textSha: "sha", sessionTarget: { kind: "none" } })).toBe(false);
    expect(isGateEntryComplete({ op: "intent", at: "2026-12-15T12:00:00Z", markers: [M], textSha: "sha", sessionTarget: { kind: "malformed", reason: "malformed_session_offset" } })).toBe(false);

    // F1: domain completeness predicate returns false (never throws TypeError) on null/primitive/incomplete marker elements.
    const badMarkers: readonly unknown[] = [null, 42, "not-a-marker", ["arr"], { id: "m1" }, { nonce: "aaaaaaaaaaaaaaaa" }, { id: 1, nonce: "aaaaaaaaaaaaaaaa" }, { id: "m1", nonce: 1 }];
    for (const bad of badMarkers) {
      expect(
        isGateEntryComplete({ op: "seen", at: "2026-12-15T12:00:00Z", markers: [bad] }),
        `bad=${JSON.stringify(bad)}`,
      ).toBe(false);
    }
    expect(isGateEntryComplete({ op: "seen", at: "2026-12-15T12:00:00Z", markers: [M, null] })).toBe(false);

    const admitted = admitGateIntent(emptySeatGateState(), {
      markers: [M],
      textSha: "sha",
      sessionFile: null,
      sessionOffset: ZERO_SESSION_FILE_OFFSET,
      at: "2026-12-15T12:00:00Z",
    });
    expect(admitted.admitted).toBe(true);
    if (!admitted.admitted) throw new Error("expected admitted");
    const repeat = admitGateIntent(admitted.next, {
      markers: [M],
      textSha: "sha",
      sessionFile: null,
      sessionOffset: ZERO_SESSION_FILE_OFFSET,
      at: "2026-12-15T12:00:01Z",
    });
    expect(repeat).toEqual({ admitted: false, reason: "duplicate", next: admitted.next });

    const seen = markGateIntentSeen(admitted.next, admitted.intent, "handled", "2026-12-15T12:00:02Z");
    expect(seen.changed).toBe(true);
    const clearedAfterSeen = clearGateIntent(seen.next, admitted.intent, "late", "2026-12-15T12:00:03Z");
    expect(clearedAfterSeen.changed).toBe(false);
  });

  it("file-backed SeatGateStore agrees with domain SeatGate on admit, repeat refusal, seen, clear, and log queries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-parity-"));
    try {
      const logPath = seatGateLogPath(dir);
      const clock = () => "2026-12-15T12:00:00Z";
      const fileStore = SeatGateStore.open(logPath, gateClock(clock));
      const memJournal = new InMemoryGateJournal();
      const memGate = new SeatGate(memJournal, emptySeatGateState(), gateClock(clock));

      const f1 = fileStore.admit([M], "hello", null);
      const m1 = memGate.admit([M], gateTextSha("hello"), null, ZERO_SESSION_FILE_OFFSET);
      expect(f1?.markers).toEqual(m1?.markers);
      expect(fileStore.admit([M], "hello", null)).toBeNull();
      expect(memGate.admit([M], gateTextSha("hello"), null, ZERO_SESSION_FILE_OFFSET)).toBeNull();

      expect(gateLogInFlight(fs.readFileSync(logPath, "utf8"), M)).toBe(isGateMarkerInFlight(memGate.snapshot(), M));

      fileStore.seen(must(f1), "handled");
      memGate.seen(must(m1), "handled");
      const text = fs.readFileSync(logPath, "utf8");
      expect(gateLogRecord(text, M)).toEqual(gateMarkerSeenAt(memGate.snapshot(), M));
      expect(retiredGateLogRecord(text, M)).toEqual(retiredGateMarkerSeenAt(memGate.snapshot(), M));

      // seenByText parity on file-backed SeatGateStore
      const f2 = fileStore.admit([N], "second-msg", null);
      const m2 = memGate.admit([N], gateTextSha("second-msg"), null, ZERO_SESSION_FILE_OFFSET);
      expect(f2?.markers).toEqual(m2?.markers);
      fileStore.seenByText("second-msg", "message_start");
      memGate.seenByTextSha(gateTextSha("second-msg"), "message_start");
      expect(fileStore.open).toEqual([]);
      expect(memGate.open).toEqual([]);
      expect(gateLogRecord(fs.readFileSync(logPath, "utf8"), N)).toEqual(gateMarkerSeenAt(memGate.snapshot(), N));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
