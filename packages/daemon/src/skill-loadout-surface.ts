export {
  readProjectSkillSelection,
  readSystemSkillSelection,
  reconcileSkillLoadout,
  resolveSkillLoadout,
} from "./domain/skill-catalog.js";

// workspaces-n31: the catalog root's path judge, so a CLI command (and its tests) can pass the one a loadout judges with.
export { DEFAULT_PATH_JUDGE_IO } from "./domain/codex-mcp-servers.js";
export type { PathJudgeIo } from "./domain/codex-mcp-servers.js";

// workspaces-7c2: the catalog git judgement's reads, for the CLI's loadout commands to pass (the domain has no default in production).
export { NODE_CATALOG_GIT_READS } from "./adapters/skill-catalog-git-reads.js";
export type { CatalogGitReads } from "./domain/skill-catalog-git-judge.js";

export type {
  CatalogSkill,
  ReconcileSkillLoadoutResult,
  ResolveSkillLoadoutResult,
  SkillCatalogFailure,
  SkillLoadout,
  SkillProjectionReceipt,
  SkillProjectionStatus,
  SkillRuntime,
  SkillSelectionSource,
} from "./domain/skill-catalog.js";
