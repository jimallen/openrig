// workspaces-vf4pb.5: safe, bounded, read-only adapter reading Claude Code's native Code Mode activity (REPL cells and the tool calls
// made from them) from each live Claude seat's own current transcript. Reads newest-first in chunks, yielding between them, and stops
// once the asked window is covered, so a short window does not read a long conversation. It says per seat how much was read
// (complete / truncated / unreadable / missing): a bounded or failed read is never presented as a complete zero.
import fs from "node:fs";
import path from "node:path";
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
import { seatOwnerRigOf } from "../domain/session-name.js";
import type { Instant } from "../domain/time-values.js";
import { openConfinedJsonl } from "./confined-jsonl-file.js";

/** Upper bound read from the end of one Claude transcript; past it the read is truncated, never a complete count. */
export const CLAUDE_TRANSCRIPT_MAX_BYTES: number = 256 * 1024 * 1024;
const CLAUDE_TRANSCRIPT_CHUNK_BYTES: number = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

const readAt = promisify(fs.read);

export interface ClaudeSeatTranscriptTarget {
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly transcriptPath: string | null;
  /** The `projects/` directory of the Claude home this seat runs on; transcriptPath must be strictly inside it. */
  readonly allowedRoots: readonly string[];
}

/** The transcript targets of every live Claude seat; rigId is the rig NAME of its member@rig session, as on graph records. */
export function claudeTranscriptTargetsOf<Row extends { readonly runtime: string | null; readonly canonicalSessionName: string | null }>(
  rows: readonly Row[],
  paths: {
    readonly transcriptPathOf: (seat: string) => string | null;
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
      transcriptPath: paths.transcriptPathOf(seat),
      allowedRoots: paths.allowedRootsOf(row),
    });
  }
  return targets;
}

type ReadExtent = Pick<ClaudeTranscriptCoverage, "status" | "coveredSince">;

interface SeatTranscriptRead {
  readonly facts: readonly NativeClaudeReplFact[];
  readonly extent: ReadExtent;
}

function unread(status: "unreadable" | "missing"): SeatTranscriptRead {
  return { facts: [], extent: { status, coveredSince: null } };
}

export class ClaudeTranscriptReplReader implements ClaudeNativeReplReader {
  private readonly targets: () => readonly ClaudeSeatTranscriptTarget[];
  private readonly maxBytes: number;
  private readonly chunkBytes: number;

  constructor(deps: {
    readonly targets: () => readonly ClaudeSeatTranscriptTarget[];
    readonly maxBytes?: number | undefined;
    readonly chunkBytes?: number | undefined;
  }) {
    this.targets = deps.targets;
    this.maxBytes = Math.max(1, Math.trunc(deps.maxBytes ?? CLAUDE_TRANSCRIPT_MAX_BYTES));
    this.chunkBytes = Math.max(1, Math.trunc(deps.chunkBytes ?? CLAUDE_TRANSCRIPT_CHUNK_BYTES));
  }

  async readNativeRepl(scope: NativeClaudeReplScope): Promise<NativeClaudeReplRead> {
    let targets: readonly ClaudeSeatTranscriptTarget[];
    try {
      targets = this.targets();
    } catch {
      return { facts: [], coverage: [], enumeration: "unreadable" };
    }
    const facts: NativeClaudeReplFact[] = [];
    const coverage: ClaudeTranscriptCoverage[] = [];
    for (const target of targets) {
      if (scope.rig !== null && target.rigId !== scope.rig) continue;
      if (scope.seat !== null && target.ownerSession !== scope.seat) continue;
      let read: SeatTranscriptRead;
      try {
        read = await readSeat(target, scope.sinceIso, this.maxBytes, this.chunkBytes);
      } catch {
        read = unread("unreadable");
      }
      coverage.push({ rigId: target.rigId, ownerSession: target.ownerSession, ...read.extent });
      for (const fact of read.facts) facts.push(fact);
    }
    return { facts, coverage, enumeration: "complete" };
  }
}

async function readSeat(target: ClaudeSeatTranscriptTarget, sinceIso: Instant | null, maxBytes: number, chunkBytes: number): Promise<SeatTranscriptRead> {
  if (!target.transcriptPath) return unread("missing");
  const opened = openConfinedJsonl(target.transcriptPath, target.allowedRoots);
  if (opened.status !== "open") return unread(opened.status);
  try {
    const tally = new ClaudeTranscriptTally(path.basename(target.transcriptPath, ".jsonl"), target);
    const extent = await tallyBackwards(opened, tally, { sinceIso, maxBytes, chunkBytes });
    // Content without one record of this conversation says nothing about it.
    if (opened.size > 0 && !tally.readOwnRecords) return unread("unreadable");
    return { facts: tally.activity(), extent };
  } finally {
    fs.closeSync(opened.fd);
  }
}

async function tallyBackwards(
  opened: { readonly fd: number; readonly size: number },
  tally: ClaudeTranscriptTally,
  bounds: { readonly sinceIso: Instant | null; readonly maxBytes: number; readonly chunkBytes: number },
): Promise<ReadExtent> {
  const floor = Math.max(0, opened.size - bounds.maxBytes);
  let extent: ReadExtent = { status: "truncated", coveredSince: null };
  let end = opened.size;
  // The bytes of a line whose start is in a chunk not read yet.
  let partialLine: Buffer = Buffer.alloc(0);
  while (end > floor && !rolloutCoversWindow(extent, bounds.sinceIso)) {
    const start = Math.max(floor, end - bounds.chunkBytes);
    const bytes = Buffer.concat([await readExactly(opened.fd, start, end - start), partialLine]);
    end = start;
    const firstWholeLine = start === 0 ? 0 : bytes.indexOf(NEWLINE) + 1;
    if (start > 0 && firstWholeLine === 0) {
      partialLine = bytes;
      continue;
    }
    partialLine = bytes.subarray(0, firstWholeLine);
    const latest = tally.addLines(bytes.subarray(firstWholeLine).toString("utf8").split("\n"));
    if (latest !== null) extent = { status: "truncated", coveredSince: claudeTranscriptCoveredSince(latest) };
  }
  return end === 0 ? { status: "complete", coveredSince: null } : extent;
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
