// workspaces-s4jl: the NARROW `@openrig/daemon/database-ownership` public surface. `rig destroy` claims a daemon database's ownership lock
// through the daemon's adapter, the same one the daemon holds for its life, before it moves or removes the database. The binding is the caller's:
// the CLI passes its lazy one (sqlite-binding.ts).
export { createDatabaseOwnershipClaim, databaseOwnershipRoot } from "./adapters/sqlite-database-ownership.js";
export { DAEMON_NOT_STARTED_DATABASE } from "./domain/database-ownership.js";
export type { DatabaseOwnership } from "./domain/database-ownership.js";
