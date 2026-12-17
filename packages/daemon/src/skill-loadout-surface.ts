export {
  readProjectSkillSelection,
  readSystemSkillSelection,
  reconcileSkillLoadout,
  resolveSkillLoadout,
} from "./domain/skill/skill-catalog.js";

// workspaces-n31: the catalog root's path judge, so a CLI command (and its tests) can pass the one a loadout judges with.
import { nodePathJudgeIo } from "./adapters/node-path-judge-io.js";
import type { NodePathJudgeIo } from "./adapters/node-path-judge-io.js";
/** The real file system, with the fixed temp roots only: what a CLI command passes (the daemon builds its own with the host's temp directory). */
export const NODE_PATH_JUDGE_IO: NodePathJudgeIo = nodePathJudgeIo(null);
export type { PathJudgeIo } from "./domain/provider/codex/codex-mcp-servers.js";

// workspaces-7c2: the catalog git judgement's reads, for the CLI's loadout commands to pass (the domain has no default in production).
export { NODE_CATALOG_GIT_READS } from "./adapters/skill-catalog-git-reads.js";
// workspaces-je62: the file tree's reads and the projection's file port, for the CLI to pass (the domain holds no node default).
export { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "./adapters/skill-catalog-tree-reads.js";
// workspaces-43k2.76 C10: the host wall clock for CLI reconcileSkillLoadout calls.
export { systemClock } from "./adapters/system-clock.js";
export type { CatalogRepositoryReads } from "./domain/skill/skill-catalog-repository-reads.js";

export type {
  CatalogSkill,
  ReconcileSkillLoadoutResult,
  ResolveSkillLoadoutResult,
  SkillCatalogFailure,
  SkillLoadout,
  SkillProjectionReceipt,
  SkillProjectionStatus,
  SkillSelectionSource,
} from "./domain/skill/skill-catalog.js";
export type { NativeRuntime } from "./domain/runtime.js";
