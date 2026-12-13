// The hosts context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of hosts goes through this file.
export { LOCAL_HOST_ID, resolvesToLocalHost } from "./fanout-contract.js";
export type { AggregatedPayload, PerHostStatus } from "./fanout-contract.js";
export { loadHostRegistry, resolveHost, resolvePlacementHost } from "./hosts-registry-reader.js";
export type { HostEntry, HostRegistryLoadResult, HttpHostEntry } from "./hosts-registry-reader.js";
export type { RemoteDaemonClient, RemoteHostAnswer, RemoteHostOperation } from "./remote-daemon-client.js";
