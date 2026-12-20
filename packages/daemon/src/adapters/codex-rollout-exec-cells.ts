// workspaces-vf4pb.2: safe, bounded, read-only adapter reading native Codex Code Mode `exec` cells
// from each Codex seat's current rollout JSONL. Uses the same lstat + O_NONBLOCK | O_NOFOLLOW + fstat
// regular-file safety guard as `codex-rollout-open-calls.ts` (never follows symlinks, never blocks on FIFOs).
import fs from "node:fs";
import {
  parseCodexRolloutExecCells,
  type CodexNativeExecReader,
  type NativeCodexExecCell,
} from "../domain/code-mode-exec/ports.js";

/** Upper bound read from the tail of one Codex rollout file when counting native `exec` cells. */
export const CODEX_EXEC_ROLLOUT_MAX_BYTES: number = 16 * 1024 * 1024;

export interface CodexSeatRolloutTarget {
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly rolloutPath: string | null;
}

/**
 * Safely read whole UTF-8 lines from the last `maxBytes` of a regular file, or `null` if the path
 * is not a regular file (refusing symlinks, FIFOs, sockets, devices, or directories).
 */
function safeTailLines(filePath: string, maxBytes: number): string[] | null {
  if (!fs.lstatSync(filePath).isFile()) return null;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size === 0) return [];
    const cap = Math.max(1, Math.trunc(maxBytes));
    const start = Math.max(0, stat.size - cap - 1);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const n = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buffer.subarray(0, offset).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      if (nl === -1) return [];
      return text.slice(nl + 1).split("\n");
    }
    return text.split("\n");
  } finally {
    fs.closeSync(fd);
  }
}

export class CodexRolloutExecCellsReader implements CodexNativeExecReader {
  private readonly targets: () => readonly CodexSeatRolloutTarget[];
  private readonly maxBytes: number;

  constructor(deps: {
    readonly targets: () => readonly CodexSeatRolloutTarget[];
    readonly maxBytes?: number | undefined;
  }) {
    this.targets = deps.targets;
    this.maxBytes = deps.maxBytes ?? CODEX_EXEC_ROLLOUT_MAX_BYTES;
  }

  listNativeExecCells(): readonly NativeCodexExecCell[] {
    const results: NativeCodexExecCell[] = [];
    let targets: readonly CodexSeatRolloutTarget[];
    try {
      targets = this.targets();
    } catch {
      return [];
    }
    for (const target of targets) {
      if (!target.rolloutPath) continue;
      try {
        const lines = safeTailLines(target.rolloutPath, this.maxBytes);
        if (!lines || lines.length === 0) continue;
        const cells = parseCodexRolloutExecCells(lines, {
          rigId: target.rigId,
          ownerSession: target.ownerSession,
        });
        for (const cell of cells) results.push(cell);
      } catch {
        // Missing, rotated, or unreadable rollout produces no cells and never fails the summary.
      }
    }
    return results;
  }
}
