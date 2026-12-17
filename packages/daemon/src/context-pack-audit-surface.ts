// workspaces-h07j: surface for the CLI's daemon-independent escaping-atom dry count (`rig context check --local`).
// Reuses the ONE ContextPackLibraryService + NodeContextPackShelf so CLI and daemon share identical containment logic.
import { existsSync } from "node:fs";
import nodePath from "node:path";
import { createNodeContextPackShelf } from "./adapters/node-context-pack-shelf.js";
import { systemClock } from "./adapters/system-clock.js";
import {
  ContextPackLibraryService,
  type ContextPackLibraryRoot,
  type EscapingAtomAudit,
  type EscapingAtomAuditRoot,
  type EscapingLibraryAtom,
  type EscapingPackFile,
} from "./domain/context-packs/context-pack-library-service.js";
export { openRigContextLibraryRoots } from "./domain/instance-initialization.js";

export type {
  ContextPackLibraryRoot,
  EscapingAtomAudit,
  EscapingAtomAuditRoot,
  EscapingLibraryAtom,
  EscapingPackFile,
};

/** Resolve the daemon's bundled builtin context-packs directory if present on disk. */
export function builtinContextPacksRoot(): string | null {
  const candidate = nodePath.resolve(import.meta.dirname, "../context-packs");
  return existsSync(candidate) ? candidate : null;
}

/** Run the read-only escaping-atom dry count directly over `roots` through the node context-pack shelf. */
export function auditContextPackRoots(roots: ContextPackLibraryRoot[]): EscapingAtomAudit {
  return new ContextPackLibraryService({
    roots,
    shelf: createNodeContextPackShelf(),
    clock: systemClock,
  }).auditEscapingAtoms();
}
