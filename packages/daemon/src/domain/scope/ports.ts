// The scope context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of scope goes through this file.
export { parseLogicalCheckboxes } from "./logical-checkbox.js";
export type { LogicalCheckboxItem } from "./logical-checkbox.js";
export { NODE_FILE_PRECEDENCE, isNodeFile, resolveNodeFile, resolveNodeFileVia, resolveNotesFile, withSpecFirst } from "./node-file.js";
export { GENERIC_SCAFFOLD_ACCEPTANCE, hasAuthoredNumberedItem, isPlaceholderOnlyBlock, isPristineScaffoldSection, isScaffoldPlaceholderText, selectProofContractBody } from "./scaffold-placeholder.js";
export { MISSION_BRIEF_HEADERS } from "./scope-audit.js";
export type { ScopeFsDeps } from "./scope-view-projection.js";

// The domain root's (core's) imports of this context come through here too (workspaces-43k2.40; the kernel-core-boundary census
// enforces it). Re-exports only; the code lives where it did. A type is here when it is in the signature of a name published here.
export { isMissionDotId, isSliceDotId } from "./dot-id.js";
