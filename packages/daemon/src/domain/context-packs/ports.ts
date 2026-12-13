// The context-packs context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of context-packs goes through this file.
export type { ContextPackLibraryService } from "./context-pack-library-service.js";
export { parseManifest } from "./manifest-parser.js";
export { isSafePackRef } from "./ref-safety.js";
export { estimateTokensFromBytes } from "./token-estimate.js";
