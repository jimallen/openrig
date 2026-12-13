// The gateway context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of gateway goes through this file.
export { connectionsProjection, readConnectionConfiguration } from "./connections-projection.js";
export type { ConnectionAuditLog } from "./connections-projection.js";
export { LOCAL_HUMAN_INBOX_ADDRESS } from "./destination-resolver.js";
export { noHumanRegistry, projectionPath, resolveRegisteredHumanAddress } from "./human-registry.js";
export type { HumanRegistryFiles, LoadResult } from "./human-registry.js";
export { readRegisteredHumanReadiness } from "./human-readiness-query.js";
export type { HumanReadinessQuery } from "./human-readiness-query.js";
export type { PendingDigestMemberships } from "./digest-memberships.js";
export { listPendingHumanAlerts } from "./slack/queue-access.js";
export { OUTBOUND_OP } from "./slack/outbound-driver.js";
export { DEFAULT_CONFIG } from "./slack/config.js";
export type { SlackConnectorConfig, SlackConnectorFiles } from "./slack/config.js";

// The domain root's (core's) imports of this context come through here too (workspaces-43k2.40; the kernel-core-boundary census
// enforces it). Re-exports only; the code lives where it did. A type is here when it is in the signature of a name published here.
export { classifyDestination, terminalTransportFor } from "./destination-resolver.js";
export type { DestinationClass } from "./destination-resolver.js";
export { resolveExternal } from "./external-admission.js";
export type { OperatorDeliveryEngine } from "./operator-delivery-engine.js";

export { createSlackLifecycleOperation } from "./slack-enable-operation.js";
export type { SlackLifecycle, SlackLifecycleInput, SlackLifecyclePorts, SlackLifecycleValue, SlackOperation } from "./slack-enable-operation.js";
export type { ChannelActor, ChannelOperation, ChannelOperationLedger, ChannelState } from "./channel-operations.js";
