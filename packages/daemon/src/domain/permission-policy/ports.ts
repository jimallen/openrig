// The permission-policy context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of permission-policy goes through this file.
export { parsePolicySpec, validatePolicySpec } from "./policy-spec.js";
