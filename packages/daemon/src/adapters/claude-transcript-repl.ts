// workspaces-vf4pb.5: safe, bounded, read-only adapter reading Claude Code's native Code Mode activity (REPL cells and the tool calls
// made from them) from each live Claude seat's own current transcript, and only from the file and records of the session id OpenRig
// recorded for that seat (review-318 F1). It says per seat how much was read (complete / truncated / unreadable / missing): a bounded
// or failed read is never presented as a complete zero.
//
// Transcripts reach hundreds of MiB, so no request reads one whole (review-318 F2). An in-memory index per transcript keeps what was
// tallied and which bytes; a request reads the lines appended since, then older ones, one chunk per seat in turn, and stops at the asked
// window, the request's byte budget or its time budget. What it did not reach is truncated, and the next request goes on from there.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import {
  ClaudeTranscriptTally,
  claudeTranscriptCoveredSince,
  rolloutCoversWindow,
  usesNativeClaudeCodeMode,
  type ClaudeNativeReplReader,
  type ClaudeTranscriptCoverage,
  type NativeClaudeReplFact,
  type NativeClaudeReplRead,
  type NativeClaudeReplScope,
} from "../domain/code-mode-exec/ports.js";
import type { ClaudeSeatConversation } from "../domain/seat/ports.js";
import { seatOwnerRigOf } from "../domain/session-name.js";
import type { Instant } from "../domain/time-values.js";
import { openConfinedJsonl } from "./confined-jsonl-file.js";

/** The most transcript bytes one request reads, over all seats. */
export const CLAUDE_TRANSCRIPT_REQUEST_BYTES: number = 64 * 1024 * 1024;
/** How long one request may go on starting reads, its wait for an earlier request included; well inside the CLI's 5 s. */
export const CLAUDE_TRANSCRIPT_REQUEST_MS: number = 1500;
/** Small, because parsing a chunk holds the event loop. */
const CLAUDE_TRANSCRIPT_CHUNK_BYTES: number = 1024 * 1024;
const REWRITE_MARK_BYTES = 64;
const NEWLINE = 0x0a;

const readAt = promisify(fs.read);

export interface ClaudeSeatTranscriptTarget {
  readonly rigId: string | null;
  readonly ownerSession: string;
  /** The conversation recorded for the seat; null when none is known. */
  readonly conversation: ClaudeSeatConversation | null;
  /** The `projects/` directory of the Claude home this seat runs on; the transcript must be strictly inside it. */
  readonly allowedRoots: readonly string[];
}

/** The transcript targets of every live Claude seat; rigId is the rig NAME of its member@rig session, as on graph records. */
export function claudeTranscriptTargetsOf<Row extends { readonly runtime: string | null; readonly canonicalSessionName: string | null }>(
  rows: readonly Row[],
  paths: {
    readonly conversationOf: (seat: string) => ClaudeSeatConversation | null;
    readonly allowedRootsOf: (row: Row) => readonly string[];
  },
): ClaudeSeatTranscriptTarget[] {
  const targets: ClaudeSeatTranscriptTarget[] = [];
  for (const row of rows) {
    if (!usesNativeClaudeCodeMode(row.runtime) || row.canonicalSessionName === null) continue;
    const seat = row.canonicalSessionName;
    targets.push({
      rigId: seatOwnerRigOf(seat) ?? null,
      ownerSession: seat,
      conversation: paths.conversationOf(seat),
      allowedRoots: paths.allowedRootsOf(row),
    });
  }
  return targets;
}

type ReadExtent = Pick<ClaudeTranscriptCoverage, "status" | "coveredSince">;

/** What one transcript has given so far: every line in bytes [from, to) is tallied. `to` is null until the first chunk is read. */
class TranscriptIndex {
  private readonly tally: ClaudeTranscriptTally;
  private readonly baseStride: number;
  private stat: fs.Stats;
  private from = 0;
  private to: number | null = null;
  /** The last bytes before `to`: a transcript rewritten in place no longer has them there. */
  private mark: Buffer = Buffer.alloc(0);
  /** Every line up to the end of the file is tallied. */
  private tailRead = false;
  /** The latest time in the oldest chunk tallied: what is not read yet is no newer, but for Claude's disorder. */
  private oldestChunkLatestMs: number | null = null;
  /** Grows while one line is longer than it. */
  private stride: number;

  constructor(conversationId: string, seat: ClaudeSeatTranscriptTarget, stat: fs.Stats, stride: number) {
    this.tally = new ClaudeTranscriptTally(conversationId, seat);
    this.stat = stat;
    this.baseStride = stride;
    this.stride = stride;
    if (stat.size === 0) this.markRead(0, Buffer.alloc(0));
  }

  /** Take in the file as it is now; false when it is not the file this index read, or no longer only that file with more appended. */
  async follows(fd: number, stat: fs.Stats): Promise<boolean> {
    const prior = this.stat;
    if (stat.dev !== prior.dev || stat.ino !== prior.ino || stat.size < prior.size) return false;
    if (stat.size === prior.size) return stat.mtimeMs === prior.mtimeMs;
    if (this.to === null) return false;
    const mark = await readExactly(fd, this.to - this.mark.length, this.mark.length);
    if (!mark.equals(this.mark)) return false;
    this.stat = stat;
    this.tailRead = false;
    return true;
  }

  /** Read the next chunk this window needs; the bytes read, 0 when it needs none or the next one does not fit `allowance`. */
  async advance(fd: number, sinceIso: Instant | null, allowance: number): Promise<number> {
    const forward = this.to !== null && !this.tailRead;
    if (!forward && this.to !== null && (this.from === 0 || rolloutCoversWindow(this.extent(), sinceIso))) return 0;
    const unread = forward ? this.stat.size - (this.to ?? 0) : this.to === null ? this.stat.size : this.from;
    const length = Math.min(this.stride, unread);
    if (length > allowance) return 0;
    if (forward) await this.readAppended(fd, this.to ?? 0, length);
    else await this.readOlder(fd, unread - length, length);
    return length;
  }

  extent(): ReadExtent {
    if (this.tailRead && this.from === 0) {
      // Content without one record of this conversation says nothing about it.
      return { status: this.stat.size > 0 && !this.tally.readOwnRecords ? "unreadable" : "complete", coveredSince: null };
    }
    const latest = this.tailRead ? this.oldestChunkLatestMs : null;
    return { status: "truncated", coveredSince: latest === null ? null : claudeTranscriptCoveredSince(latest) };
  }

  activity(sinceIso: Instant | null): readonly NativeClaudeReplFact[] {
    return this.tally.activity(sinceIso);
  }

  private async readAppended(fd: number, start: number, length: number): Promise<void> {
    const bytes = await readExactly(fd, start, length);
    const wholeLines = bytes.lastIndexOf(NEWLINE) + 1;
    const atEnd = start + length === this.stat.size;
    if (wholeLines === 0 && !atEnd) {
      this.stride *= 2;
      return;
    }
    this.stride = this.baseStride;
    // The last line may still be being written: it is tallied if it parses, and read again once more is appended.
    this.tallyLines(atEnd ? bytes : bytes.subarray(0, wholeLines));
    if (wholeLines > 0) this.markRead(start + wholeLines, bytes.subarray(0, wholeLines));
    this.tailRead = atEnd;
  }

  private async readOlder(fd: number, start: number, length: number): Promise<void> {
    const bytes = await readExactly(fd, start, length);
    const firstWholeLine = start === 0 ? 0 : bytes.indexOf(NEWLINE) + 1;
    const isFirstRead = this.to === null;
    // No line starts in this chunk: read a longer one.
    if (start > 0 && (firstWholeLine === 0 || (!isFirstRead && firstWholeLine === length))) {
      this.stride *= 2;
      return;
    }
    this.stride = this.baseStride;
    if (isFirstRead) this.markRead(start + bytes.lastIndexOf(NEWLINE) + 1, bytes.subarray(0, bytes.lastIndexOf(NEWLINE) + 1));
    this.from = start + firstWholeLine;
    this.oldestChunkLatestMs = this.tallyLines(bytes.subarray(firstWholeLine)) ?? this.oldestChunkLatestMs;
  }

  private markRead(to: number, before: Buffer): void {
    this.to = to;
    this.mark = Buffer.from(before.subarray(Math.max(0, before.length - REWRITE_MARK_BYTES)));
    this.tailRead = true;
  }

  private tallyLines(bytes: Buffer): number | null {
    return this.tally.addLines(bytes.toString("utf8").split("\n"));
  }
}

/** One seat's part of a request: an open transcript with its index, or why there is none. */
type SeatRead =
  | { readonly kind: "open"; readonly target: ClaudeSeatTranscriptTarget; readonly key: string; readonly fd: number; readonly index: TranscriptIndex; failed: boolean }
  | { readonly kind: "none"; readonly target: ClaudeSeatTranscriptTarget; readonly status: "unreadable" | "missing" };

function indexKeyOf(target: ClaudeSeatTranscriptTarget): string {
  return JSON.stringify([target.ownerSession, target.conversation?.conversationId, target.conversation?.transcriptPath]);
}

export class ClaudeTranscriptReplReader implements ClaudeNativeReplReader {
  private readonly targets: () => readonly ClaudeSeatTranscriptTarget[];
  private readonly requestBytes: number;
  private readonly requestMs: number;
  private readonly chunkBytes: number;
  private readonly nowMs: () => number;
  private readonly indexes: Map<string, TranscriptIndex> = new Map();
  private turn: Promise<unknown> = Promise.resolve();

  constructor(deps: {
    readonly targets: () => readonly ClaudeSeatTranscriptTarget[];
    readonly requestBytes?: number | undefined;
    readonly requestMs?: number | undefined;
    readonly chunkBytes?: number | undefined;
    /** Milliseconds on a monotonic clock. */
    readonly nowMs?: (() => number) | undefined;
  }) {
    this.targets = deps.targets;
    this.requestBytes = deps.requestBytes ?? CLAUDE_TRANSCRIPT_REQUEST_BYTES;
    this.requestMs = deps.requestMs ?? CLAUDE_TRANSCRIPT_REQUEST_MS;
    this.chunkBytes = Math.max(1, Math.trunc(deps.chunkBytes ?? CLAUDE_TRANSCRIPT_CHUNK_BYTES));
    this.nowMs = deps.nowMs ?? ((): number => performance.now());
  }

  /** Requests take turns on the indexes. One that waited past its time budget reads nothing more and answers from what is indexed. */
  readNativeRepl(scope: NativeClaudeReplScope): Promise<NativeClaudeReplRead> {
    const deadlineMs = this.nowMs() + this.requestMs;
    const read = this.turn.then(() => this.readInTurn(scope, deadlineMs));
    this.turn = read.catch(() => undefined);
    return read;
  }

  private async readInTurn(scope: NativeClaudeReplScope, deadlineMs: number): Promise<NativeClaudeReplRead> {
    let targets: readonly ClaudeSeatTranscriptTarget[];
    try {
      targets = this.targets();
    } catch {
      return { facts: [], coverage: [], enumeration: "unreadable" };
    }
    this.forgetAllBut(targets);
    const seats: SeatRead[] = [];
    try {
      for (const target of targets) {
        if (scope.rig !== null && target.rigId !== scope.rig) continue;
        if (scope.seat !== null && target.ownerSession !== scope.seat) continue;
        seats.push(await this.openSeat(target));
      }
      await this.readWithinBudget(seats, scope.sinceIso, deadlineMs);
      return this.answer(seats, scope.sinceIso);
    } finally {
      for (const seat of seats) if (seat.kind === "open") fs.closeSync(seat.fd);
    }
  }

  private forgetAllBut(targets: readonly ClaudeSeatTranscriptTarget[]): void {
    const live = new Set(targets.map(indexKeyOf));
    for (const key of this.indexes.keys()) if (!live.has(key)) this.indexes.delete(key);
  }

  private async openSeat(target: ClaudeSeatTranscriptTarget): Promise<SeatRead> {
    if (!target.conversation) return { kind: "none", target, status: "missing" };
    const { transcriptPath, conversationId } = target.conversation;
    // Claude names a transcript after its session: a file of another session is not this seat's, whatever it holds.
    if (path.basename(transcriptPath) !== `${conversationId}.jsonl`) return { kind: "none", target, status: "unreadable" };
    const opened = openConfinedJsonl(transcriptPath, target.allowedRoots);
    if (opened.status !== "open") return { kind: "none", target, status: opened.status };
    const key = indexKeyOf(target);
    try {
      const stat = fs.fstatSync(opened.fd);
      let index = this.indexes.get(key);
      if (!index || !(await index.follows(opened.fd, stat))) index = new TranscriptIndex(conversationId, target, stat, this.chunkBytes);
      this.indexes.set(key, index);
      return { kind: "open", target, key, fd: opened.fd, index, failed: false };
    } catch {
      fs.closeSync(opened.fd);
      this.indexes.delete(key);
      return { kind: "none", target, status: "unreadable" };
    }
  }

  /** One chunk per seat in turn, so a long transcript never keeps another seat's newest lines from being read. */
  private async readWithinBudget(seats: readonly SeatRead[], sinceIso: Instant | null, deadlineMs: number): Promise<void> {
    let allowance = this.requestBytes;
    let reading = seats.filter((seat) => seat.kind === "open");
    while (reading.length > 0) {
      const unfinished: typeof reading = [];
      for (const seat of reading) {
        if (this.nowMs() >= deadlineMs) return;
        try {
          const bytes = await seat.index.advance(seat.fd, sinceIso, allowance);
          allowance -= bytes;
          if (bytes > 0) unfinished.push(seat);
        } catch {
          seat.failed = true;
          this.indexes.delete(seat.key);
        }
      }
      reading = unfinished;
    }
  }

  private answer(seats: readonly SeatRead[], sinceIso: Instant | null): NativeClaudeReplRead {
    const facts: NativeClaudeReplFact[] = [];
    const coverage: ClaudeTranscriptCoverage[] = [];
    for (const seat of seats) {
      const extent: ReadExtent = seat.kind === "none" ? { status: seat.status, coveredSince: null } : seat.failed ? { status: "unreadable", coveredSince: null } : seat.index.extent();
      coverage.push({ rigId: seat.target.rigId, ownerSession: seat.target.ownerSession, ...extent });
      if (seat.kind === "open" && !seat.failed) for (const fact of seat.index.activity(sinceIso)) facts.push(fact);
    }
    return { facts, coverage, enumeration: "complete" };
  }
}

async function readExactly(fd: number, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await readAt(fd, buffer, offset, length - offset, start + offset);
    if (bytesRead <= 0) throw new Error("transcript_shorter_than_opened");
    offset += bytesRead;
  }
  return buffer;
}
