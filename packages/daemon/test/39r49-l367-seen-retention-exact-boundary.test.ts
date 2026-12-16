// 39r49 L367 — a durable seen record is prunable from the exact instant it has been kept for the retention period
// (age == retentionMs), not one millisecond later. An off-by-one here keeps every record one tick longer than the
// documented retention floor; "at least retentionMs before now" is the stated invariant (seen-retention.ts header).

import { describe, expect, it } from "vitest";
import {
  isSeenRecordPrunable,
  SEEN_RETENTION_MS,
  type SeenRetentionCandidate,
  type SeenRetentionContext,
} from "../src/domain/seat-messaging/seen-retention.js";

const RECORDED_AT = "2026-01-01T00:00:00.000Z";
const RECORDED_MS = Date.parse(RECORDED_AT);
const RETENTION_MS = 60_000;

const candidate: SeenRetentionCandidate = {
  id: "msg-boundary",
  nonce: "aaaaaaaaaaaaaaaa",
  recordedAt: RECORDED_AT,
  durable: true,
  transcriptPath: null,
};

function context(nowMs: number, retentionMs?: number): SeenRetentionContext {
  return {
    nowMs,
    retentionMs,
    activeTranscripts: new Set<string>(),
    presentKeys: new Set<string>(),
    isMessageOpen: () => false,
  };
}

describe("39r49 L367 seen-record retention boundary", () => {
  it("is prunable at exactly retentionMs of age, and not one millisecond earlier", () => {
    expect(isSeenRecordPrunable(candidate, context(RECORDED_MS + RETENTION_MS - 1, RETENTION_MS))).toBe(false);
    expect(isSeenRecordPrunable(candidate, context(RECORDED_MS + RETENTION_MS, RETENTION_MS))).toBe(true);
    expect(isSeenRecordPrunable(candidate, context(RECORDED_MS + RETENTION_MS + 1, RETENTION_MS))).toBe(true);
  });

  it("applies the same inclusive boundary to the default seven-day retention", () => {
    expect(isSeenRecordPrunable(candidate, context(RECORDED_MS + SEEN_RETENTION_MS - 1))).toBe(false);
    expect(isSeenRecordPrunable(candidate, context(RECORDED_MS + SEEN_RETENTION_MS))).toBe(true);
  });
});
