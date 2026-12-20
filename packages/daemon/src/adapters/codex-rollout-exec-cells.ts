// workspaces-vf4pb.2: safe, bounded, read-only adapter reading native Codex Code Mode `exec` cells
// from each Codex seat's current rollout JSONL. Confines every open strictly inside the seat's trusted
// Codex home roots via OpenRig's race-safe C4 opener (`openWorkspaceFileC4`), refusing ancestor symlinks,
// leaf symlinks, paths outside allowedRoots, non-.jsonl files, and FIFOs (review-262 F2).
import fs from "node:fs";
import path from "node:path";
import {
  parseCodexRolloutExecCells,
  type CodexNativeExecReader,
  type NativeCodexExecCell,
} from "../domain/code-mode-exec/ports.js";
import { openWorkspaceFileC4 } from "./code-mode-executor.js";

/** Upper bound read from the tail of one Codex rollout file when counting native `exec` cells. */
export const CODEX_EXEC_ROLLOUT_MAX_BYTES: number = 16 * 1024 * 1024;

export interface CodexSeatRolloutTarget {
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly rolloutPath: string | null;
  /** Trusted Codex home / rollout root directories that `rolloutPath` must remain strictly inside. */
  readonly allowedRoots: readonly string[];
}

function lexicalRelativeInside(root: string, candidate: string): string | null {
  const rel = path.relative(root, candidate);
  if (rel.length === 0 || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

/**
 * Resolve `filePath` lexically inside one of `allowedRoots`, then open it via `openWorkspaceFileC4`
 * (which walks every ancestor with `lstatSync` refusing symlinks, opens with `O_NOFOLLOW | O_NONBLOCK`,
 * verifies regular file via `fstatSync`, and verifies open fd containment on macOS and Linux).
 * Returns whole UTF-8 lines from the last `maxBytes`, or `null` if refused or unreadable.
 */
function safeConfinedTailLines(
  filePath: string,
  allowedRoots: readonly string[],
  maxBytes: number,
): string[] | null {
  if (!path.isAbsolute(filePath) || !filePath.endsWith(".jsonl") || allowedRoots.length === 0) {
    return null;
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
      return null;
    }
    try {
      if (opened.size === 0) return [];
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
      const text = buffer.subarray(0, offset).toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl === -1) return [];
        return text.slice(nl + 1).split("\n");
      }
      return text.split("\n");
    } finally {
      fs.closeSync(opened.fd);
    }
  }
  return null;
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
        const lines = safeConfinedTailLines(target.rolloutPath, target.allowedRoots, this.maxBytes);
        if (!lines || lines.length === 0) continue;
        const cells = parseCodexRolloutExecCells(lines, {
          rigId: target.rigId,
          ownerSession: target.ownerSession,
        });
        for (const cell of cells) results.push(cell);
      } catch {
        // Missing, rotated, refused, or unreadable rollout produces no cells and never fails the summary.
      }
    }
    return results;
  }
}
