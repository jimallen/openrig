// The skill context's published offering to the domain root (core) and the other contexts (workspaces-43k2.40, under Jim's Q001 rule
// that ports.ts is a context's contract; the kernel-core-boundary census enforces it). Re-exports only; the code lives where it did.
// A type is here when it is in the signature of a name published here.
export type { CatalogRepositoryReads } from "./skill-catalog-repository-reads.js";
export type { CatalogTreeReads } from "./skill-catalog-tree-reads.js";
export { CATALOG_GIT_FIX, CATALOG_ROOT_FIX, catalogGitDirs, catalogGitProblem, catalogRootRefusal, catalogRootVerdict, inspectSkillDirectory, isKeptPluginSkill, listPluginSkillNames, resolvePluginSkills, resolveSkillLoadout } from "./skill-catalog.js";
export type { ReconcileSkillLoadoutResult, SkillLoadout } from "./skill-catalog.js";
export { discoverSkillsForRuntime, parseSkillFrontmatter } from "./skill-discovery.js";
