// workspaces-vgjv.1: pure retention eligibility policy for hook-gate seen records.
//
// A seen record (<OPENRIG_HOME>/state/seat-gates/<seat>/seen/<sha256>) blocks duplicate
// delivery of an (id, nonce) pair while any retry or in-flight send could still emit it.
// Records grow without bound unless expired durable records are pruned.
//
// Pruning is fail-closed and allowed ONLY when ALL FOUR invariants hold:
//   1. record.durable === true (non-durable records are never pruned).
//   2. recordedAt is a valid timestamp at least `retentionMs` (default 7 days) before `nowMs`.
//   3. The record is neither present in the live transcript scan nor tied to an active
//      transcript (preventing any live-scan skip or prune/re-create churn).
//   4. No open or unsettled delivery/message row exists for the record's id or its parent
//      message id (`messageOfPart`), verified via `isMessageOpen` (throws fail closed).

import { messageOfPart } from "./long-message.js";
import { messageId } from "./ports.js";

/** Default retention floor for durable seen/ records: 7 days. */
export const SEEN_RETENTION_MS: number = 7 * 24 * 60 * 60 * 1000;

export interface SeenRetentionCandidate {
  readonly id: string;
  readonly nonce: string;
  readonly recordedAt: string;
  readonly durable: boolean;
  readonly transcriptPath: string | null;
}

export interface SeenRetentionPolicy {
  /** True when any open or unsettled delivery/message row still exists for `messageId`. */
  readonly isMessageOpen: (messageId: string) => boolean;
  /** Minimum age in ms before a durable seen record may be pruned (default `SEEN_RETENTION_MS`). */
  readonly retentionMs?: number | undefined;
}

export interface SeenRetentionContext extends SeenRetentionPolicy {
  readonly nowMs: number;
  /** Transcript paths currently active for the seat (live transcripts + declared gate transcript). */
  readonly activeTranscripts: ReadonlySet<string>;
  /** Marker keys (`${id}:${nonce}`) discovered in the live transcript scan. */
  readonly presentKeys: ReadonlySet<string>;
}

/** Whether a single seen record may be safely pruned without weakening any delivery guarantee. */
export function isSeenRecordPrunable(candidate: SeenRetentionCandidate, ctx: SeenRetentionContext): boolean {
  if (candidate.durable !== true) return false;
  const retentionMs = ctx.retentionMs ?? SEEN_RETENTION_MS;
  if (!Number.isFinite(retentionMs) || retentionMs < 0) return false;
  if (!Number.isFinite(ctx.nowMs)) return false;
  const recordedMs = Date.parse(candidate.recordedAt);
  if (!Number.isFinite(recordedMs)) return false;
  if (ctx.nowMs - recordedMs < retentionMs) return false;

  const key = `${candidate.id}:${candidate.nonce}`;
  if (ctx.presentKeys.has(key)) return false;
  if (candidate.transcriptPath !== null && ctx.activeTranscripts.has(candidate.transcriptPath)) return false;

  const parentId = messageOfPart(messageId(candidate.id));
  try {
    if (ctx.isMessageOpen(parentId)) return false;
    if (parentId !== candidate.id && ctx.isMessageOpen(candidate.id)) return false;
  } catch {
    return false;
  }
  return true;
}
