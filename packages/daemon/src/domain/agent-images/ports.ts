// The agent-images context's published offering to the domain root (core) and the other contexts (workspaces-43k2.40, under Jim's Q001 rule
// that ports.ts is a context's contract; the kernel-core-boundary census enforces it). Re-exports only; the code lives where it did.
// A type is here when it is in the signature of a name published here.
export type { AgentImageLibraryService } from "./agent-image-library-service.js";
export { AgentImageError } from "./agent-image-types.js";
export type { AgentImageEntry } from "./agent-image-types.js";
export type { DiscoveryOutcome } from "./resume-token-discovery.js";
export { chooseForkImageNames, decideForkImageRetention, decideForkImageTarget } from "./fork-image-decision.js";
export type { ForkConvergenceOutcome, ForkImageNames, ForkImageRetention, ForkImageRetentionInput, ForkTargetDecision, ForkTargetLookup, ForkTargetRig } from "./fork-image-decision.js";
export { buildForkMemberFragment, SeatForkService } from "./seat-fork-service.js";
export type {
  ForkAddMemberPort,
  ForkAddMemberRequest,
  ForkAddMemberResult,
  ForkImageAttachment,
  ForkImageCleanupFailure,
  ForkImageLibrary,
  ForkImageRecord,
  ForkMemberEdge,
  ForkSnapshotCapturer,
  SeatForkCommand,
  SeatForkDeps,
  SeatForkOutcome,
} from "./seat-fork-service.js";
