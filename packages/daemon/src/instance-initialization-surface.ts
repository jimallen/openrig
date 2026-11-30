export {
  ensureOpenRigInstance,
  instanceHomeConflict,
  formatInstanceInitializationConflicts,
  prepareInstanceHome,
  type OpenRigInstanceInitializationOptions,
  type OpenRigInstanceInitializationResult,
} from "./domain/instance-initialization.js";
export {
  ensureDefaultWorkspace,
  workspaceScaffoldDirs,
  workspaceScaffoldFiles,
  type InitializationConflict,
  type InitializationFsOps,
  type InitWorkspaceResult,
  type ManagedPathKind,
} from "./domain/workspace/default-workspace-scaffold.js";
export { nodeInstancePrivacy } from "./adapters/instance-privacy-fs.js";
export { nodeInitializationFs } from "./adapters/node-initialization-fs.js";

export { configuredPathConflict } from "./domain/instance-privacy.js";
