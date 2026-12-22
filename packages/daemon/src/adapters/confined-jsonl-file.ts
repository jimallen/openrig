// workspaces-vf4pb.2 / workspaces-vf4pb.5: the one confined, read-only open of a seat's own conversation record (a Codex rollout, a
// Claude transcript). The path must be a .jsonl strictly inside one of the seat's trusted roots, and is opened by OpenRig's race-safe
// C4 opener (openWorkspaceFileC4), which refuses ancestor and leaf symlinks, FIFOs and paths that escape the root (review-262 F2).
import fs from "node:fs";
import path from "node:path";
import { openWorkspaceFileC4 } from "./code-mode-executor.js";

export type ConfinedJsonlOpen =
  | { readonly status: "open"; readonly fd: number; readonly size: number }
  | { readonly status: "unreadable" | "missing" };

function lexicalRelativeInside(root: string, candidate: string): string | null {
  const rel = path.relative(root, candidate);
  if (rel.length === 0 || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

/** Open filePath inside the first of allowedRoots that contains it; the caller reads from the descriptor and closes it. */
export function openConfinedJsonl(filePath: string, allowedRoots: readonly string[]): ConfinedJsonlOpen {
  if (!path.isAbsolute(filePath) || !filePath.endsWith(".jsonl")) return { status: "unreadable" };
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
    try {
      return { status: "open", ...openWorkspaceFileC4(rootReal, rel, { isDenied: () => false }) };
    } catch {
      // Classification only (the open above already refused): no entry at the path is a missing record, anything else unreadable.
      return fs.lstatSync(normalizedTarget, { throwIfNoEntry: false }) === undefined ? { status: "missing" } : { status: "unreadable" };
    }
  }
  return { status: "unreadable" };
}
