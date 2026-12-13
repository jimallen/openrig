// The files context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of files goes through this file.
export { FileWriteError, sha256Hex } from "./file-write-service.js";
export type { FileWriteService } from "./file-write-service.js";
export { PathSafety, decodeAllowlist } from "./path-safety.js";
export type { AllowlistRoot, ProtectedPathsInput } from "./path-safety.js";
