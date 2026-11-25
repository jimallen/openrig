// workspaces-c09x: the NARROW `@openrig/daemon/self-host-identity` public surface. The CLI reads the daemon's own host identity
// (its origin on direct-endpoint requests) through the daemon's adapter instead of its own copy of the SQL. Read side only: the
// mint and reconcile writes stay inside the daemon.
export { readSelfHostIdentity } from "./adapters/sqlite-self-host-identity-records.js";
export type { SelfHostIdentity } from "./domain/self-host-identity-records.js";
