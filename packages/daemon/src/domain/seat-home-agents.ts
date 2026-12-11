// Pure domain port and symlink-safe atomic policies for isolated `<seat_home>/AGENTS.md`
// materialization, writes, and teardown cleanup (Roadmap #64 / U6).
//
// Domain core: zero `node:fs` or adapter imports. Every filesystem operation crosses
// the narrow `SeatHomeAgentsFsOps` port implemented in `adapters/node-seat-home-files.ts`.
import nodePath from "node:path";
import { stripManagedBlocks, type ManagedBlockMergeFsOps } from "./managed-blocks.js";

export type SeatHomePathKind = "file" | "dir" | "symlink" | "other" | "missing";

export interface SeatHomeAgentsFsOps {
  lstat(path: string): SeatHomePathKind;
  readFile(path: string): string;
  mkdirp(path: string): void;
  /** Atomically write content to `path` via a temp file in the same directory + rename (never follows a leaf symlink). */
  writeFileAtomic(path: string, content: string): void;
  removeFile(path: string): void;
}

export type SeatHomeAgentsResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Walk every directory component from `nodePath.dirname(targetPath)` up to `stopAtRoot`
 * (inclusive of the seat's immediate parent and state-root children, stopping before
 * `stopAtRoot` itself or after `maxDepth` levels). Refuses if any existing component
 * is a symlink so a write or strip can never escape the seat home via a symlinked ancestor.
 */
export function assertNoSymlinkedAncestors(
  ops: Pick<SeatHomeAgentsFsOps, "lstat">,
  targetPath: string,
  stopAtRoot?: string,
  maxDepth: number = stopAtRoot ? 8 : 2,
): SeatHomeAgentsResult {
  const stop = stopAtRoot ? nodePath.resolve(stopAtRoot) : null;
  let current = nodePath.resolve(nodePath.dirname(targetPath));
  for (let depth = 0; depth < maxDepth; depth++) {
    const kind = ops.lstat(current);
    if (kind === "symlink") {
      return { ok: false, error: `refusing seat_home AGENTS.md operation through symlinked directory "${current}"` };
    }
    if (kind !== "missing" && kind !== "dir") {
      return { ok: false, error: `refusing seat_home AGENTS.md operation: ancestor "${current}" is ${kind}, not a directory` };
    }
    if (stop && current === stop) break;
    const parent = nodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { ok: true };
}

/**
 * Prepare `<seat_home>/AGENTS.md` for seat-owned writes:
 * - Refuses any symlinked ancestor directory.
 * - If the leaf is a symlink (e.g. Codex's default link to shared `~/.codex/AGENTS.md`
 *   or a linked Pi AGENTS.md), copies its readable content into a seat-owned regular file
 *   via unlink + atomic temp-file-and-rename so the shared target is never mutated.
 * - Refuses non-regular non-symlink leaves (directories, FIFOs, devices).
 */
export function prepareSeatHomeAgentsFile(
  ops: SeatHomeAgentsFsOps,
  targetPath: string,
  stopAtRoot?: string,
): SeatHomeAgentsResult {
  const ancestorCheck = assertNoSymlinkedAncestors(ops, targetPath, stopAtRoot);
  if (!ancestorCheck.ok) return ancestorCheck;

  const leafKind = ops.lstat(targetPath);
  if (leafKind === "symlink") {
    let seeded = "";
    try { seeded = ops.readFile(targetPath); } catch { /* dangling or unreadable shared link */ }
    ops.removeFile(targetPath);
    ops.mkdirp(nodePath.dirname(targetPath));
    ops.writeFileAtomic(targetPath, seeded);
    return { ok: true };
  }
  if (leafKind === "dir" || leafKind === "other") {
    return { ok: false, error: `refusing to write seat_home AGENTS.md: "${targetPath}" is ${leafKind}` };
  }
  if (leafKind === "missing") {
    ops.mkdirp(nodePath.dirname(targetPath));
  }
  return { ok: true };
}

/**
 * Symlink-safe atomic write to `<seat_home>/AGENTS.md`: checks ancestors, materializes
 * any leaf symlink into a seat-owned regular file, then writes `content` atomically via
 * temp-file-and-rename.
 */
export function writeSeatHomeAgentsAtomic(
  ops: SeatHomeAgentsFsOps,
  targetPath: string,
  content: string,
  stopAtRoot?: string,
): SeatHomeAgentsResult {
  const prep = prepareSeatHomeAgentsFile(ops, targetPath, stopAtRoot);
  if (!prep.ok) return prep;
  // Re-verify immediately before atomic rename so a mid-call ancestor swap is caught.
  const recheck = assertNoSymlinkedAncestors(ops, targetPath, stopAtRoot);
  if (!recheck.ok) return recheck;
  ops.writeFileAtomic(targetPath, content);
  return { ok: true };
}

/**
 * Symlink-safe teardown strip for `<seat_home>/AGENTS.md`:
 * - Refuses any symlinked ancestor directory (no-op, never follows).
 * - Only strips when the leaf itself is a seat-owned regular file (`lstat === "file"`).
 *   Never strips through a symlink (protecting shared `~/.codex/AGENTS.md` or `~/.pi/agent/AGENTS.md`).
 * - Removes only OpenRig's managed blocks, writing back atomically (or deleting if empty).
 */
export function stripSeatHomeManagedBlocks(
  ops: SeatHomeAgentsFsOps,
  targetPath: string,
  stopAtRoot?: string,
): { ok: true; touched: boolean } | { ok: false; error: string; touched: false } {
  const ancestorCheck = assertNoSymlinkedAncestors(ops, targetPath, stopAtRoot);
  if (!ancestorCheck.ok) return { ok: false, error: ancestorCheck.error, touched: false };

  const leafKind = ops.lstat(targetPath);
  if (leafKind !== "file") {
    return { ok: true, touched: false };
  }

  const original = ops.readFile(targetPath);
  const stripped = stripManagedBlocks(original);
  if (stripped === original) {
    return { ok: true, touched: false };
  }
  if (stripped.trim().length === 0) {
    ops.removeFile(targetPath);
  } else {
    ops.writeFileAtomic(targetPath, stripped);
  }
  return { ok: true, touched: true };
}

/**
 * Pure domain decorator wrapping `ManagedBlockMergeFsOps` so writes (and directory creation)
 * targeting `seatHomeTarget` go through `writeSeatHomeAgentsAtomic` + `assertNoSymlinkedAncestors`
 * while reads of unrelated source files delegate to `sourceFs`.
 */
export function createSeatHomeManagedBlockFsOps(
  seatHomeOps: SeatHomeAgentsFsOps,
  seatHomeTarget: string,
  sourceFs: ManagedBlockMergeFsOps,
  stopAtRoot?: string,
): ManagedBlockMergeFsOps {
  const resolvedTarget = nodePath.resolve(seatHomeTarget);
  const isTarget = (p: string): boolean => nodePath.resolve(p) === resolvedTarget;
  return {
    exists: (p) => {
      if (!isTarget(p)) return sourceFs.exists(p);
      const check = assertNoSymlinkedAncestors(seatHomeOps, p, stopAtRoot);
      if (!check.ok) throw new Error(check.error);
      const kind = seatHomeOps.lstat(p);
      return kind === "file" || kind === "symlink";
    },
    readFile: (p) => {
      if (!isTarget(p)) return sourceFs.readFile(p);
      const check = assertNoSymlinkedAncestors(seatHomeOps, p, stopAtRoot);
      if (!check.ok) throw new Error(check.error);
      return seatHomeOps.readFile(p);
    },
    writeFile: (p, content) => {
      if (!isTarget(p)) {
        sourceFs.writeFile(p, content);
        return;
      }
      const res = writeSeatHomeAgentsAtomic(seatHomeOps, p, content, stopAtRoot);
      if (!res.ok) throw new Error(res.error);
    },
    mkdirp: (p) => {
      if (nodePath.resolve(p) === nodePath.dirname(resolvedTarget)) {
        const check = assertNoSymlinkedAncestors(seatHomeOps, seatHomeTarget, stopAtRoot);
        if (!check.ok) throw new Error(check.error);
        seatHomeOps.mkdirp(p);
        return;
      }
      sourceFs.mkdirp?.(p);
    },
  };
}
