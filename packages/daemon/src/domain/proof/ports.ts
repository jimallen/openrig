// The proof context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of proof goes through this file.
export { JudgmentError, resolveProjectRoot, UNAVAILABLE_PROOF_FS, readMissionReadiness, readProofContract, readSliceReadiness } from "./judgments.js";
export type { MissionReadiness, ProofPolicyRead, ProofReadFs, ScopeReadiness } from "./judgments.js";
