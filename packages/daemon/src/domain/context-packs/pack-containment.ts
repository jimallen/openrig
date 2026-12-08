// workspaces-h07j: single domain containment predicate and operator guidance for pack-contained library reads.
// Pure path math only (no I/O): shared by LibraryProfileSource, makeProfileReadFile, and ContextPackLibraryService.

import { isAbsolute, relative, sep } from "node:path";

/**
 * True iff `realTarget` lies inside `realRoot` (or equals `realRoot`) by path-segment comparison.
 * Never uses bare string prefix (`startsWith`), which falsely treats `/pack-evil/a.md` as inside `/pack`
 * and falsely rejects `..hidden.md` inside `/pack`.
 */
export function isPathWithinRoot(realRoot: string, realTarget: string): boolean {
  if (realRoot.length === 0 || realTarget.length === 0) return false;
  const rel = relative(realRoot, realTarget);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Actionable operator guidance when a library atom or pack file resolves outside its pack.
 * Names the atom/ref, its nominal path, the pack's physical directory, and the resolved target.
 */
export function formatEscapingLibraryAtomGuidance(opts: {
  atomLabel: string;
  nominalPath: string;
  packRealPath: string;
  targetRealPath: string;
}): string {
  return (
    `${opts.atomLabel} refused: '${opts.nominalPath}' resolves outside pack '${opts.packRealPath}' to '${opts.targetRealPath}' — ` +
    `library atoms must stay inside their pack; replace the symlink with a regular file inside the pack or move the target into '${opts.packRealPath}'.`
  );
}
