// The workspace context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of workspace goes through this file.
export { ProjectReadError, belongsToProject, inferCatalogProject, rigFromSession, selectCatalogProject } from "./project-catalog.js";
export type { CatalogReader } from "./project-catalog.js";
export { registerBundleProject } from "./project-registration.js";
export type { ProjectRegistrationResult } from "./project-registration.js";
