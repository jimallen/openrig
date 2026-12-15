// The queue context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of queue goes through this file.
export { classifyDestinationNode, classifyDestinationNodeViaDirectory, isPriorNodeDestination, listingDestinationClassifier, splitByDestinationNode } from "./queue-destination-node.js";
export type { DestinationClassifier, DestinationNodeStatus, QueueDestinationNodeMeta } from "./queue-destination-node.js";
export { findQueueRecovery, recoveryId, recoveryTag } from "./queue-recovery.js";
export { decideTargetRepo } from "./queue-target-repo.js";
export type { SourceWorkspaces } from "./queue-target-repo.js";
export { isClosedState, isOpenState, isTerminalState, QUEUE_STATES, TERMINAL_QUEUE_STATES } from "./queue-states.js";
export type { QueueState } from "./queue-states.js";
export { CLAIM_ADOPTED_NOTE_PREFIX, CLAIM_TRANSITION_NOTE, isClaimNote, isClaimStep, readWaitingView } from "./queue-waiting.js";
export type { WaitingActivityReader, WaitingRecoveryOwner, WaitingView } from "./queue-waiting.js";

// The domain root's (core's) imports of queue come through here too (workspaces-43k2.38; the kernel-core-boundary census enforces it).
// Most are the queue aggregate's own operations, used by its repository (queue-repository.ts), its wake ladder and its views, which still
// sit at the domain root; pocg10-queue-folder-census keeps these modules in domain/queue/, so they are reached here rather than moved.
// A type is here when it is in the signature of a name published here.
export { SYSTEM_FALLBACK_ACTOR } from "./fallback-actor.js";
export type { FallbackActor } from "./fallback-actor.js";
export { deriveCrossHostSuccessorId, inheritHandoffSuccessor, planCrossHostHandoff } from "./queue-handoff-successor.js";
export type { HandoffSuccessorFields, HandoffSuccessorOverrides } from "./queue-handoff-successor.js";
export { renderQueueFallbackNudge, renderQueueHandoffNudge } from "./queue-nudge-text.js";
export { derivePickup } from "./queue-pickup.js";
export type { PickupReceipt } from "./queue-pickup.js";
export { LADDER_ATTEMPT_PREFIX, LADDER_EXHAUSTED_PREFIX, LADDER_RUNG_PREFIX } from "./queue-ladder-notes.js";
export { armQueueWait, backOffQueueWait, evaluateQueueWait, refreshQueueWaits, retargetQueueWait } from "./queue-wait-backoff.js";
export { USAGE_LIMIT_BLOCKER_TAG } from "./queue-wake-repository.js";
export type { ParkWakeStatus, QueueWakes } from "./queue-wake-repository.js";
export { admitQueueDestination } from "./queue-destination-admission.js";
export type { QueueDestinationAdmissionPorts } from "./queue-destination-admission.js";
