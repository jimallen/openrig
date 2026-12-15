// workspaces-0t3no: pure domain tests for seat-gate custody value objects and reconciliation policy (in-memory fakes, zero I/O).
import { describe, expect, it } from "vitest";
import {
  parseGateSessionTarget,
  parseSessionFileOffset,
  planGateIntentCustody,
  reconcileGateIntents,
  ZERO_SESSION_FILE_OFFSET,
  type OpenGateIntentCustody,
  type SessionFileOffset,
} from "../src/domain/seat-messaging/seat-gate-custody.js";

describe("SessionFileOffset value object", () => {
  it("accepts non-negative safe integers and normalizes -0 to 0", () => {
    expect(parseSessionFileOffset(0)).toBe(0);
    expect(Object.is(parseSessionFileOffset(-0), 0)).toBe(true);
    expect(parseSessionFileOffset(1)).toBe(1);
    expect(parseSessionFileOffset(4096)).toBe(4096);
    expect(parseSessionFileOffset(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(ZERO_SESSION_FILE_OFFSET).toBe(0);
  });

  it("rejects every malformed, negative, fractional, non-finite, and unsafe value", () => {
    const invalid: unknown[] = [
      { unexpected: "not an offset" },
      undefined,
      null,
      "0",
      "42",
      "",
      false,
      true,
      [],
      [0],
      -1,
      -100,
      0.5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      1e20,
    ];
    for (const raw of invalid) {
      expect(parseSessionFileOffset(raw), `expected null for ${String(raw)}`).toBeNull();
    }
  });
});

describe("parseGateSessionTarget and planGateIntentCustody", () => {
  it("clears when sessionFile is null regardless of persisted offset", () => {
    expect(parseGateSessionTarget(null, 0)).toEqual({ kind: "none" });
    expect(parseGateSessionTarget(null, { unexpected: "not an offset" })).toEqual({ kind: "none" });
    expect(planGateIntentCustody(parseGateSessionTarget(null, { bad: true }))).toEqual({
      kind: "clear",
      via: "restart_not_in_session",
    });
  });

  it("plans a validated read when sessionFile is a string and offset is a valid SessionFileOffset", () => {
    const target = parseGateSessionTarget("/tmp/s.jsonl", 128);
    expect(target).toEqual({ kind: "file", path: "/tmp/s.jsonl", offset: 128 });
    expect(planGateIntentCustody(target)).toEqual({
      kind: "read",
      sessionFile: "/tmp/s.jsonl",
      sessionOffset: 128,
    });
  });

  it("fails closed to unsettled when sessionFile is non-null and offset is malformed", () => {
    const target = parseGateSessionTarget("/tmp/s.jsonl", { unexpected: "not an offset" });
    expect(target).toEqual({ kind: "malformed", reason: "malformed_session_offset" });
    expect(planGateIntentCustody(target)).toEqual({
      kind: "unsettled",
      reason: "malformed_session_offset",
    });
  });

  it("fails closed to unsettled when sessionFile is neither null nor a string", () => {
    for (const badFile of [undefined, 123, {}, [], true]) {
      const target = parseGateSessionTarget(badFile, 0);
      expect(target).toEqual({ kind: "malformed", reason: "malformed_session_file" });
      expect(planGateIntentCustody(target)).toEqual({
        kind: "unsettled",
        reason: "malformed_session_file",
      });
    }
  });
});

describe("reconcileGateIntents", () => {
  interface FakeIntent extends OpenGateIntentCustody {
    readonly id: string;
  }

  it("leaves a malformed-offset intent unsettled without invoking read, seen, or clear while settling valid siblings", () => {
    const intents: FakeIntent[] = [
      { id: "bad-offset", textSha: "sha-a", sessionTarget: parseGateSessionTarget("/tmp/s.jsonl", { bad: true }) },
      { id: "bad-file", textSha: "sha-b", sessionTarget: parseGateSessionTarget(42, 0) },
      { id: "no-file", textSha: "sha-c", sessionTarget: parseGateSessionTarget(null, { bad: true }) },
      { id: "matched", textSha: "sha-d", sessionTarget: parseGateSessionTarget("/tmp/s.jsonl", 64) },
      { id: "absent", textSha: "sha-e", sessionTarget: parseGateSessionTarget("/tmp/s.jsonl", 64) },
      { id: "unreadable", textSha: "sha-f", sessionTarget: parseGateSessionTarget("/tmp/unreadable.jsonl", 0) },
    ];
    const reads: { sessionFile: string; offset: SessionFileOffset }[] = [];
    const seen: { id: string; via: string }[] = [];
    const cleared: { id: string; via: string }[] = [];

    const unsettled = reconcileGateIntents(intents, {
      readSessionShas: (sessionFile, offset) => {
        reads.push({ sessionFile, offset });
        if (sessionFile === "/tmp/unreadable.jsonl") return null;
        return ["sha-d"];
      },
      markSeen: (intent, via) => { seen.push({ id: intent.id, via }); },
      clearIntent: (intent, via) => { cleared.push({ id: intent.id, via }); },
    });

    expect(unsettled).toBe(3);
    expect(reads).toEqual([
      { sessionFile: "/tmp/s.jsonl", offset: 64 },
      { sessionFile: "/tmp/s.jsonl", offset: 64 },
      { sessionFile: "/tmp/unreadable.jsonl", offset: 0 },
    ]);
    expect(seen).toEqual([{ id: "matched", via: "session_file" }]);
    expect(cleared).toEqual([
      { id: "no-file", via: "restart_not_in_session" },
      { id: "absent", via: "restart_not_in_session" },
    ]);
  });

  it("matches identical texts oldest-first per (sessionFile, offset, textSha)", () => {
    const intents: FakeIntent[] = [
      { id: "first", textSha: "dup", sessionTarget: parseGateSessionTarget("/tmp/s.jsonl", 10) },
      { id: "second", textSha: "dup", sessionTarget: parseGateSessionTarget("/tmp/s.jsonl", 10) },
    ];
    const seen: string[] = [];
    const cleared: string[] = [];
    const unsettled = reconcileGateIntents(intents, {
      readSessionShas: () => ["dup"],
      markSeen: (intent) => { seen.push(intent.id); },
      clearIntent: (intent) => { cleared.push(intent.id); },
    });
    expect(unsettled).toBe(0);
    expect(seen).toEqual(["first"]);
    expect(cleared).toEqual(["second"]);
  });
});
