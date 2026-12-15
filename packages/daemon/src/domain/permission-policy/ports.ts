// The permission-policy context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of permission-policy goes through this file.
export { parsePolicySpec, validatePolicySpec } from "./policy-spec.js";

// The domain root's (core's) imports of this context come through here too (workspaces-43k2.40; the kernel-core-boundary census
// enforces it). Re-exports only; the code lives where it did. A type is here when it is in the signature of a name published here.
export { builtinLaunchPosture, resolvePermissionPolicyAttachment, resolvePermissionPolicyRefValue, validatePermissionPolicyRef } from "./policy-ref.js";
export type { ResolvedPolicyAttachment } from "./policy-ref.js";
export {
  KERNEL_CLAUDE_ALLOW,
  TEAM_CLAUDE_ALLOW,
  TEAM_CLAUDE_ASK,
  postureFor,
} from "./permission-posture.js";
export type {
  ClaudeCommandRules,
  HarnessPosture,
  PermissionPosture,
  PermissionPostureInput,
} from "./permission-posture.js";
