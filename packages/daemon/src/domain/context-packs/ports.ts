// The context-packs context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of context-packs goes through this file.
export type { ContextPackLibraryService } from "./context-pack-library-service.js";
export { parseManifest } from "./manifest-parser.js";
export { isSafePackRef } from "./ref-safety.js";
export { estimateTokensFromBytes } from "./token-estimate.js";

// The domain root's (core's) imports of this context come through here too (workspaces-43k2.40; the kernel-core-boundary census
// enforces it). Re-exports only; the code lives where it did. A type is here when it is in the signature of a name published here.
export type { RestorePendingMarkerSource, SeatRecapShelf } from "./seat-recap-ports.js";
export { RECAP_FILENAME, listRecapChain } from "./seat-recap-store.js";

// The default work context a profile compose adds (workspaces-43k2.50.10, F315): profile selection, the seat and mission
// grants, the legacy default walk and project.yaml install interpretation. The profile route is its consumer. Re-exports only.
export {
  composeDefaultWorkContext,
  decideLegacyWorkspace,
  decideMissionWalk,
  decideSeatContext,
  decideWorkContextRequest,
  interpretProjectInstall,
  selectContextProfile,
} from "./default-work-context.js";
export type {
  DefaultWorkContextDecision,
  LegacyWorkspaceDecision,
  MissionWalkDecision,
  ProfileSelection,
  ProfileSelectionRefusal,
  ProjectInstall,
  ProjectManifestFact,
  SeatContextDecision,
  WorkContextRequestDecision,
  WorkContextRequestRefusal,
  WorkMetaEntries,
  WorkPieceMeta,
} from "./default-work-context.js";
