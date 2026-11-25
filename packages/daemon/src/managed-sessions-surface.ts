// workspaces-egy6.15: the NARROW `@openrig/daemon/managed-sessions` public surface. `rig destroy` lists the sessions a daemon database manages
// through the daemon's adapter instead of its own SQL over the daemon's private schema. Read side only.
export { listManagedSessionNames } from "./adapters/sqlite-managed-sessions.js";
export type { ManagedAttachmentType } from "./adapters/sqlite-managed-sessions.js";
