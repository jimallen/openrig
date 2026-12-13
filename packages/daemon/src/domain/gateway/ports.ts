// The gateway context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of gateway goes through this file.
export { connectionsProjection, readConnectionConfiguration } from "./connections-projection.js";
export type { ConnectionAuditLog } from "./connections-projection.js";
export { LOCAL_HUMAN_INBOX_ADDRESS } from "./destination-resolver.js";
export { noHumanRegistry, projectionPath, resolveRegisteredHumanAddress } from "./human-registry.js";
export type { HumanRegistryFiles, LoadResult } from "./human-registry.js";
export { DEFAULT_CONFIG } from "./slack/config.js";
export type { SlackConnectorFiles } from "./slack/config.js";
