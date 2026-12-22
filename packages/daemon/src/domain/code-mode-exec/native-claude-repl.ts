// workspaces-vf4pb.5: pure domain model, port and transcript rules for Claude Code's native Code Mode: the `REPL` cells a model
// runs and the tool calls made from inside them. Zero I/O, zero ambient clock reads.
//
// The record shape, measured on Claude Code 2.1.354 transcripts:
// - a cell is an `assistant` record holding a `tool_use` block named REPL;
// - a tool call made from a cell is an `assistant` record with `isVirtual: true` whose block id starts with `repl_`;
// - a cell that failed to start adds a virtual REPL block (`repl-error-...`): neither a cell nor a tool call;
// - `api-request-blob` records repeat the blocks of earlier records: duplicates, never counted;
// - a forked conversation copies its parent's records, restamping `sessionId` but keeping the parent's `session_id`.
import { instantOf, timeTextOf, type Instant, type TimeText } from "../time-values.js";
import { rolloutCoversWindow, type CodexRolloutCoverageStatus } from "./native-codex-exec.js";

/** Claude Code's native Code Mode tool name. */
export const NATIVE_CLAUDE_REPL_TOOL_NAME = "REPL";

const TOOL_CALL_FROM_CELL_ID_PREFIX = "repl_";

/**
 * How far a transcript record can sit after a newer one: Claude writes a cell's records when they settle, not in time order
 * (553 s measured, against its 600 s cell limit). A partial read claims coverage only this far after what it stopped at.
 */
export const CLAUDE_TRANSCRIPT_DISORDER_MS: number = 60 * 60 * 1000;

/** One `REPL` cell the seat's model ran, or one tool call made from inside a cell. */
export interface NativeClaudeReplFact {
  readonly kind: "cell" | "tool_call";
  readonly blockId: string;
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly createdAt: TimeText;
}

/**
 * How much of a Claude seat's current transcript was read, in the terms of a Codex rollout read (native-codex-exec.ts), or partial:
 * read to its start, except for a record too long to hold. No later read adds what that record holds.
 */
export type ClaudeTranscriptCoverageStatus = CodexRolloutCoverageStatus | "partial";

/** How much of one live Claude seat's current transcript was read. */
export interface ClaudeTranscriptCoverage {
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly status: ClaudeTranscriptCoverageStatus;
  /** For a truncated or partial read: every record of the conversation at or after this time was read. */
  readonly coveredSince: TimeText | null;
}

/** One read of live Claude seats; `enumeration` is `unreadable` when the seats could not be listed: no evidence, never zero. */
export interface NativeClaudeReplRead {
  readonly facts: readonly NativeClaudeReplFact[];
  readonly coverage: readonly ClaudeTranscriptCoverage[];
  readonly enumeration: "complete" | "unreadable";
}

/** Which seats and how far back a caller needs; `null` is every rig, every seat, all time. */
export interface NativeClaudeReplScope {
  readonly rig: string | null;
  readonly seat: string | null;
  readonly sinceIso: Instant | null;
}

/** Outbound port reading native Claude Code Mode activity from live Claude seats' own transcripts. */
export interface ClaudeNativeReplReader {
  readNativeRepl(scope: NativeClaudeReplScope): Promise<NativeClaudeReplRead>;
}

function toPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

function parseRecord(line: string): Record<string, unknown> | null {
  try {
    return toPlainRecord(JSON.parse(line));
  } catch {
    return null;
  }
}

function kindOfBlock(block: Record<string, unknown>, isVirtual: boolean): NativeClaudeReplFact["kind"] | null {
  if (!isVirtual) return block["name"] === NATIVE_CLAUDE_REPL_TOOL_NAME ? "cell" : null;
  return typeof block["id"] === "string" && block["id"].startsWith(TOOL_CALL_FROM_CELL_ID_PREFIX) ? "tool_call" : null;
}

/**
 * The Code Mode activity of one conversation, tallied from its transcript lines in any order. Only the conversation's own records
 * count: a record stamped with another session (a fork's copied history) is not this seat's work, and a block counts once by id.
 */
export class ClaudeTranscriptTally {
  private readonly sessionId: string;
  private readonly seat: { readonly rigId: string | null; readonly ownerSession: string };
  /** Block id to its earliest time, per kind. */
  private readonly times: Readonly<Record<NativeClaudeReplFact["kind"], Map<string, number>>> = { cell: new Map(), tool_call: new Map() };
  private ownRecordSeen = false;

  constructor(sessionId: string, seat: { readonly rigId: string | null; readonly ownerSession: string }) {
    this.sessionId = sessionId;
    this.seat = { rigId: seat.rigId, ownerSession: seat.ownerSession };
  }

  /** Tally one run of whole lines; returns the latest time among the conversation's own records in it, or `null`. */
  addLines(lines: readonly string[]): number | null {
    let latest: number | null = null;
    for (const line of lines) {
      const record = line.length === 0 ? null : parseRecord(line);
      if (!record || !this.isOwn(record)) continue;
      this.ownRecordSeen = true;
      const atMs = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : Number.NaN;
      if (!Number.isFinite(atMs)) continue;
      if (latest === null || atMs > latest) latest = atMs;
      if (record["type"] === "assistant" && record["isSidechain"] !== true) this.addBlocks(record, atMs);
    }
    return latest;
  }

  /** Whether any record of this conversation was read; a file with content and none of them is not evidence of zero. */
  get readOwnRecords(): boolean {
    return this.ownRecordSeen;
  }

  /** The activity found so far at or after `sinceIso` (`null`: all of it). */
  activity(sinceIso: Instant | null): NativeClaudeReplFact[] {
    const sinceMs = sinceIso === null ? Number.NEGATIVE_INFINITY : Date.parse(sinceIso);
    const found: NativeClaudeReplFact[] = [];
    for (const kind of ["cell", "tool_call"] as const) {
      for (const [blockId, atMs] of this.times[kind]) {
        if (atMs >= sinceMs) found.push({ kind, blockId, rigId: this.seat.rigId, ownerSession: this.seat.ownerSession, createdAt: timeTextOf(instantOf(new Date(atMs))) });
      }
    }
    return found;
  }

  private isOwn(record: Record<string, unknown>): boolean {
    return record["sessionId"] === this.sessionId && (record["session_id"] === undefined || record["session_id"] === this.sessionId);
  }

  private addBlocks(record: Record<string, unknown>, atMs: number): void {
    const content = toPlainRecord(record["message"])?.["content"];
    if (!Array.isArray(content)) return;
    for (const raw of content) {
      const block = toPlainRecord(raw);
      if (block?.["type"] !== "tool_use" || typeof block["id"] !== "string" || block["id"].length === 0) continue;
      const kind = kindOfBlock(block, record["isVirtual"] === true);
      if (kind === null) continue;
      const prior = this.times[kind].get(block["id"]);
      if (prior === undefined || atMs < prior) this.times[kind].set(block["id"], atMs);
    }
  }
}

/** Whether a transcript read covers activity since a time, by the rule for a rollout; a partial read covers what a truncated one does. */
export function claudeTranscriptCoversWindow(coverage: Pick<ClaudeTranscriptCoverage, "status" | "coveredSince">, sinceIso: string | null): boolean {
  return rolloutCoversWindow({ status: coverage.status === "partial" ? "truncated" : coverage.status, coveredSince: coverage.coveredSince }, sinceIso);
}

/** From when a backward read that stopped at records no newer than `latestMs` has the whole conversation (see the disorder bound). */
export function claudeTranscriptCoveredSince(latestMs: number): TimeText {
  return timeTextOf(instantOf(new Date(latestMs + CLAUDE_TRANSCRIPT_DISORDER_MS)));
}
