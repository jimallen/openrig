// workspaces-vf4pb.2: safe, bounded, read-only adapter reading native Codex Code Mode exec cells
// from each Codex seat's current rollout JSONL. Confines every open strictly inside the seat's trusted
// Codex home roots via OpenRig's race-safe C4 opener (openWorkspaceFileC4), refusing ancestor symlinks,
// leaf symlinks, paths outside allowedRoots, non-.jsonl files, and FIFOs (review-262 F2). Reports, per seat,
// how completely the rollout was read (complete / truncated / unreadable / missing, review-282 F2), so a
// bounded or failed read is never presented as a complete zero.
import fs from "node:fs";
import path from "node:path";
import {
  earliestRolloutRecordTime,
  parseCodexRolloutExecCells,
  type CodexExecScriptAnalyzer,
  type CodexNativeExecReader,
  type CodexRolloutCoverage,
  type NativeCodexExecCell,
  type NativeCodexExecRead,
} from "../domain/code-mode-exec/ports.js";
import { seatOwnerRigOf } from "../domain/session-name.js";
import { openWorkspaceFileC4 } from "./code-mode-executor.js";
import { TypeScriptCodexExecScriptAnalyzer } from "./typescript-codex-exec-script-analyzer.js";

/** Upper bound read from the tail of one Codex rollout file when counting native exec cells. */
export const CODEX_EXEC_ROLLOUT_MAX_BYTES: number = 16 * 1024 * 1024;

export interface CodexSeatRolloutTarget {
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly rolloutPath: string | null;
  /** Trusted Codex home / rollout root directories that rolloutPath must remain strictly inside. */
  readonly allowedRoots: readonly string[];
}

/** The fields of a live seat inventory row that decide whether and where its Codex rollout is read. */
export interface CodexRolloutSeatRow {
  /** The rigs-table key the inventory row carries: never stamped on a target (review-282 F3). */
  readonly rigId: string;
  readonly runtime: string | null;
  readonly canonicalSessionName: string | null;
}

/**
 * The rollout targets of every live Codex seat (review-282 F3). A target's rigId is the rig NAME of its member@rig session,
 * stamped by the same seatOwnerRigOf as graph records and openrig_code_exec records, so native cells land in the same
 * [rig, seat] bucket as that seat's graphs; the inventory's rig id (a table key) is never used here.
 */
export function codexRolloutTargetsOf(
  rows: readonly CodexRolloutSeatRow[],
  paths: {
    readonly rolloutPathOf: (seat: string) => string | null;
    readonly allowedRootsOf: (seat: string) => readonly string[];
  },
): CodexSeatRolloutTarget[] {
  const targets: CodexSeatRolloutTarget[] = [];
  for (const row of rows) {
    if (row.runtime !== "codex" || row.canonicalSessionName === null) continue;
    const seat = row.canonicalSessionName;
    targets.push({
      rigId: seatOwnerRigOf(seat) ?? null,
      ownerSession: seat,
      rolloutPath: paths.rolloutPathOf(seat),
      allowedRoots: paths.allowedRootsOf(seat),
    });
  }
  return targets;
}

/** What one confined tail read produced: whole lines of the file, or why there are none. */
type RolloutTailRead =
  | { readonly status: "complete" | "truncated"; readonly lines: readonly string[] }
  | { readonly status: "unreadable" | "missing" };

function lexicalRelativeInside(root: string, candidate: string): string | null {
  const rel = path.relative(root, candidate);
  if (rel.length === 0 || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

/**
 * Resolve filePath lexically inside one of allowedRoots, then open it via openWorkspaceFileC4
 * (which walks every ancestor with lstatSync refusing symlinks, opens with O_NOFOLLOW | O_NONBLOCK,
 * verifies regular file via fstatSync, and verifies open fd containment on macOS and Linux).
 * Returns whole UTF-8 lines from the last maxBytes and whether that was the whole file, or why nothing was read.
 */
function safeConfinedTailLines(
  filePath: string,
  allowedRoots: readonly string[],
  maxBytes: number,
): RolloutTailRead {
  if (!path.isAbsolute(filePath) || !filePath.endsWith(".jsonl") || allowedRoots.length === 0) {
    return { status: "unreadable" };
  }
  const normalizedTarget = path.resolve(filePath);
  for (const rawRoot of allowedRoots) {
    if (!rawRoot || !path.isAbsolute(rawRoot)) continue;
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(rawRoot);
      if (!fs.statSync(rootReal).isDirectory()) continue;
    } catch {
      continue;
    }
    const rel =
      lexicalRelativeInside(path.resolve(rawRoot), normalizedTarget) ??
      lexicalRelativeInside(rootReal, normalizedTarget);
    if (rel === null) continue;

    let opened: { readonly fd: number; readonly size: number };
    try {
      opened = openWorkspaceFileC4(rootReal, rel, { isDenied: () => false });
    } catch {
      // Classification only (the open above already refused): no entry at the path is a missing rollout, anything else unreadable.
      return fs.lstatSync(normalizedTarget, { throwIfNoEntry: false }) === undefined ? { status: "missing" } : { status: "unreadable" };
    }
    try {
      if (opened.size === 0) return { status: "complete", lines: [] };
      const cap = Math.max(1, Math.trunc(maxBytes));
      const start = Math.max(0, opened.size - cap - 1);
      const length = opened.size - start;
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const n = fs.readSync(opened.fd, buffer, offset, length - offset, start + offset);
        if (n <= 0) break;
        offset += n;
      }
      if (offset < length) return { status: "unreadable" };
      const text = buffer.subarray(0, offset).toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        return { status: "truncated", lines: nl === -1 ? [] : text.slice(nl + 1).split("\n") };
      }
      return { status: "complete", lines: text.split("\n") };
    } finally {
      fs.closeSync(opened.fd);
    }
  }
  return { status: "unreadable" };
}

export class CodexRolloutExecCellsReader implements CodexNativeExecReader {
  private readonly targets: () => readonly CodexSeatRolloutTarget[];
  private readonly maxBytes: number;
  private readonly analyzer: CodexExecScriptAnalyzer;

  constructor(deps: {
    readonly targets: () => readonly CodexSeatRolloutTarget[];
    readonly maxBytes?: number | undefined;
    /** review-282c: parses each exec cell; TypeScript's parser unless a test supplies another. */
    readonly analyzer?: CodexExecScriptAnalyzer | undefined;
  }) {
    this.targets = deps.targets;
    this.maxBytes = deps.maxBytes ?? CODEX_EXEC_ROLLOUT_MAX_BYTES;
    this.analyzer = deps.analyzer ?? new TypeScriptCodexExecScriptAnalyzer();
  }

  readNativeExec(): NativeCodexExecRead {
    const cells: NativeCodexExecCell[] = [];
    const coverage: CodexRolloutCoverage[] = [];
    let targets: readonly CodexSeatRolloutTarget[];
    try {
      targets = this.targets();
    } catch {
      // review-282b F2: the live Codex seats could not be listed: the whole read is unreadable, never an empty complete read.
      return { cells: [], coverage: [], enumeration: "unreadable" };
    }
    for (const target of targets) {
      const seat = { rigId: target.rigId, ownerSession: target.ownerSession };
      if (!target.rolloutPath) {
        coverage.push({ ...seat, status: "missing", coveredSince: null });
        continue;
      }
      let read: RolloutTailRead;
      try {
        read = safeConfinedTailLines(target.rolloutPath, target.allowedRoots, this.maxBytes);
      } catch {
        read = { status: "unreadable" };
      }
      if (!("lines" in read)) {
        coverage.push({ ...seat, status: read.status, coveredSince: null });
        continue;
      }
      coverage.push({ ...seat, status: read.status, coveredSince: earliestRolloutRecordTime(read.lines) });
      for (const cell of parseCodexRolloutExecCells(read.lines, seat, this.analyzer)) cells.push(cell);
    }
    return { cells, coverage, enumeration: "complete" };
  }
}
