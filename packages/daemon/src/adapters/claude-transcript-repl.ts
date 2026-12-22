// workspaces-vf4pb.5: safe, bounded, read-only adapter reading Claude Code's native Code Mode activity (REPL cells and the tool calls
// made from them) from each live Claude seat's own current transcript, and only from the file and records of the session id OpenRig
// recorded for that seat (review-318 F1). It says per seat how much was read (complete / truncated / unreadable / missing): a bounded
// or failed read is never presented as a complete zero.
//
// Transcripts reach hundreds of MiB, so no request reads one whole (review-318 F2). An in-memory index per transcript keeps what was
// tallied and which bytes; a request reads the lines appended since, then older ones, one chunk per seat in turn, and stops at the asked
// window, the request's byte budget or its time budget. What it did not reach is truncated, and the next request goes on from there, in the
// middle of a line too (review-318b): a record longer than a request may read is put together over several. One past the ceiling for a
// record is passed over, and the transcript is then partial.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import {
  ClaudeTranscriptTally,
  claudeTranscriptCoveredSince,
  claudeTranscriptCoversWindow,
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
/**
 * The longest record that is parsed: its bytes are held until it is whole, and parsing it holds the event loop. 128 MiB of long strings
 * took about 0.1 s, of small values 1.4 s; the longest record in a real 52 MiB transcript was 0.3 MiB.
 */
export const CLAUDE_TRANSCRIPT_RECORD_BYTES: number = 128 * 1024 * 1024;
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

/** One line whose end or start is not read yet, held between requests so none of it is read again. Past `limit` only its length is kept. */
class UnfinishedLine {
  private readonly limit: number;
  private pieces: Buffer[] = [];
  private length = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  get bytes(): number {
    return this.length;
  }

  get tooLong(): boolean {
    return this.length > this.limit;
  }

  append(piece: Buffer): void {
    this.length += piece.length;
    this.pieces = this.tooLong ? [] : [...this.pieces, Buffer.from(piece)];
  }

  prepend(piece: Buffer): void {
    this.length += piece.length;
    this.pieces = this.tooLong ? [] : [Buffer.from(piece), ...this.pieces];
  }

  /** What is held; `null` when the line was too long to hold. */
  content(): Buffer | null {
    return this.tooLong ? null : Buffer.concat(this.pieces);
  }

  clear(): void {
    this.pieces = [];
    this.length = 0;
  }
}

/**
 * What one transcript has given so far: every line in bytes [from, to) is tallied or was passed over as too long. Around them, `older`
 * holds the end of the line before `from` and `newest` the start of the line at `to`, so each read goes on past any line, however long.
 * `to` is null until the end of the last whole line is found.
 */
class TranscriptIndex {
  private readonly tally: ClaudeTranscriptTally;
  private readonly chunkBytes: number;
  private readonly older: UnfinishedLine;
  private readonly newest: UnfinishedLine;
  private stat: fs.Stats;
  private from = 0;
  private to: number | null = null;
  /** The last bytes read at the end of the file: a transcript rewritten in place no longer has them there. */
  private mark: Buffer = Buffer.alloc(0);
  /** Everything up to the end of the file is read. */
  private tailRead = false;
  /** The latest time in the oldest lines tallied: what is not read yet is no newer, but for Claude's disorder. */
  private oldestLatestMs: number | null = null;
  /** The newest line passed over as too long, by the latest time in the lines right after it: it is no newer, but for the disorder. */
  private passedOver: { readonly nextLatestMs: number | null } | null = null;

  constructor(conversationId: string, seat: ClaudeSeatTranscriptTarget, stat: fs.Stats, limits: { readonly chunkBytes: number; readonly recordBytes: number }) {
    this.tally = new ClaudeTranscriptTally(conversationId, seat);
    this.stat = stat;
    this.chunkBytes = limits.chunkBytes;
    this.older = new UnfinishedLine(limits.recordBytes);
    this.newest = new UnfinishedLine(limits.recordBytes);
    if (stat.size === 0) {
      this.to = 0;
      this.tailRead = true;
    }
  }

  /**
   * Take in the file as it is now; false when it is not the file this index read, or no longer only that file with more appended. One that
   * grew before the end of its last whole line was found is read afresh: nothing is tallied yet, and the new end is nearer to a line's end.
   */
  async follows(fd: number, stat: fs.Stats): Promise<boolean> {
    const prior = this.stat;
    if (stat.dev !== prior.dev || stat.ino !== prior.ino || stat.size < prior.size) return false;
    if (stat.size === prior.size) return stat.mtimeMs === prior.mtimeMs;
    if (this.to === null) return false;
    const mark = await readExactly(fd, this.to + this.newest.bytes - this.mark.length, this.mark.length);
    if (!mark.equals(this.mark)) return false;
    this.stat = stat;
    this.tailRead = false;
    return true;
  }

  /** Read the next chunk this window needs, at most `allowance` bytes of it; the bytes read, 0 when it needs none. */
  async advance(fd: number, sinceIso: Instant | null, allowance: number): Promise<number> {
    const most = Math.min(this.chunkBytes, allowance);
    if (this.to === null) return this.readLastLine(fd, most);
    if (!this.tailRead) return this.readAppended(fd, this.to, most);
    if (claudeTranscriptCoversWindow(this.reach(), sinceIso)) return 0;
    const end = this.from - this.older.bytes;
    const length = Math.min(most, end);
    this.takeOlder(end - length, await readExactly(fd, end - length, length));
    return length;
  }

  extent(): ReadExtent {
    const reach = this.reach();
    // The line still being written is newer than everything tallied: nothing dates what it holds.
    const passedOver = this.newest.tooLong ? { nextLatestMs: null } : this.passedOver;
    if (passedOver === null) {
      // Content without one record of this conversation says nothing about it.
      return reach.status === "complete" && this.stat.size > 0 && !this.tally.readOwnRecords ? { status: "unreadable", coveredSince: null } : reach;
    }
    return {
      status: reach.status === "complete" ? "partial" : reach.status,
      coveredSince: this.tailRead ? coveredSinceOf(passedOver.nextLatestMs) : null,
    };
  }

  activity(sinceIso: Instant | null): readonly NativeClaudeReplFact[] {
    return this.tally.activity(sinceIso);
  }

  /** How far the reading got, whatever it passed over on the way. */
  private reach(): ReadExtent {
    if (this.tailRead && this.from === 0) return { status: "complete", coveredSince: null };
    return { status: "truncated", coveredSince: this.tailRead ? coveredSinceOf(this.oldestLatestMs) : null };
  }

  /** The first reads: back from the end of the file to the end of its last whole line. */
  private async readLastLine(fd: number, most: number): Promise<number> {
    const end = this.stat.size - this.newest.bytes;
    const length = Math.min(most, end);
    const start = end - length;
    const bytes = await readExactly(fd, start, length);
    if (end === this.stat.size) this.markEnd(bytes);
    const lineStart = bytes.lastIndexOf(NEWLINE) + 1;
    this.newest.prepend(bytes.subarray(lineStart));
    if (lineStart === 0 && start > 0) return length;
    this.to = start + lineStart;
    this.from = this.to;
    this.tailRead = true;
    this.oldestLatestMs = this.tallyNewest();
    if (lineStart > 0) this.takeOlder(start, bytes.subarray(0, lineStart));
    return length;
  }

  /** Take the bytes right before what is read; they and `older` end with a line's end. */
  private takeOlder(start: number, bytes: Buffer): void {
    // The newline that ends the line before `from` starts no line of its own.
    const last = this.older.bytes === 0 ? bytes.length - 2 : bytes.length - 1;
    const lineStart = last < 0 ? 0 : bytes.lastIndexOf(NEWLINE, last) + 1;
    this.older.prepend(bytes.subarray(lineStart));
    if (lineStart === 0 && start > 0) return;
    const line = this.older.content();
    this.older.clear();
    if (line === null) this.passedOver ??= { nextLatestMs: this.oldestLatestMs };
    const firstLineStart = start === 0 ? 0 : bytes.indexOf(NEWLINE) + 1;
    const lines = [bytes.subarray(firstLineStart, lineStart), ...(line === null ? [] : [line])];
    this.oldestLatestMs = this.tallyLines(Buffer.concat(lines)) ?? this.oldestLatestMs;
    this.from = start + firstLineStart;
    if (firstLineStart > 0) this.older.prepend(bytes.subarray(0, firstLineStart));
  }

  private async readAppended(fd: number, to: number, most: number): Promise<number> {
    const start = to + this.newest.bytes;
    const length = Math.min(most, this.stat.size - start);
    const bytes = await readExactly(fd, start, length);
    this.markEnd(bytes);
    const firstLineEnd = bytes.indexOf(NEWLINE) + 1;
    if (firstLineEnd === 0) this.newest.append(bytes);
    else {
      this.newest.append(bytes.subarray(0, firstLineEnd));
      const line = this.newest.content();
      this.newest.clear();
      if (line === null) this.passedOver = { nextLatestMs: null };
      const lastLineEnd = bytes.lastIndexOf(NEWLINE) + 1;
      const lines = [...(line === null ? [] : [line]), bytes.subarray(firstLineEnd, lastLineEnd)];
      const latestMs = this.tallyLines(Buffer.concat(lines));
      if (this.passedOver?.nextLatestMs === null) this.passedOver = { nextLatestMs: latestMs };
      this.to = start + lastLineEnd;
      this.newest.append(bytes.subarray(lastLineEnd));
    }
    this.tailRead = start + length === this.stat.size;
    if (this.tailRead) this.tallyNewest();
    return length;
  }

  /** The last line may still be being written: it is tallied if it parses, and again once more of it is appended. */
  private tallyNewest(): number | null {
    const line = this.newest.content();
    return line === null ? null : this.tallyLines(line);
  }

  private markEnd(bytes: Buffer): void {
    const end = Buffer.concat([this.mark, bytes.subarray(-REWRITE_MARK_BYTES)]);
    this.mark = Buffer.from(end.subarray(-REWRITE_MARK_BYTES));
  }

  private tallyLines(bytes: Buffer): number | null {
    return bytes.length === 0 ? null : this.tally.addLines(bytes.toString("utf8").split("\n"));
  }
}

function coveredSinceOf(latestMs: number | null): ReadExtent["coveredSince"] {
  return latestMs === null ? null : claudeTranscriptCoveredSince(latestMs);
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
  private readonly limits: { readonly chunkBytes: number; readonly recordBytes: number };
  private readonly nowMs: () => number;
  private readonly indexes: Map<string, TranscriptIndex> = new Map();
  private turn: Promise<unknown> = Promise.resolve();

  constructor(deps: {
    readonly targets: () => readonly ClaudeSeatTranscriptTarget[];
    readonly requestBytes?: number | undefined;
    readonly requestMs?: number | undefined;
    readonly chunkBytes?: number | undefined;
    readonly recordBytes?: number | undefined;
    /** Milliseconds on a monotonic clock. */
    readonly nowMs?: (() => number) | undefined;
  }) {
    this.targets = deps.targets;
    this.requestBytes = deps.requestBytes ?? CLAUDE_TRANSCRIPT_REQUEST_BYTES;
    this.requestMs = deps.requestMs ?? CLAUDE_TRANSCRIPT_REQUEST_MS;
    this.limits = {
      chunkBytes: Math.max(1, Math.trunc(deps.chunkBytes ?? CLAUDE_TRANSCRIPT_CHUNK_BYTES)),
      recordBytes: deps.recordBytes ?? CLAUDE_TRANSCRIPT_RECORD_BYTES,
    };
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
      if (!index || !(await index.follows(opened.fd, stat))) index = new TranscriptIndex(conversationId, target, stat, this.limits);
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
