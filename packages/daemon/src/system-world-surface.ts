export {
  DEFAULT_SYSTEM_WORLD_MANIFEST,
  DEFAULT_SYSTEM_WORLD_RELATIVE_PATH,
  DEFAULT_SYSTEM_WORLD_SELECTION,
  DISABLED_SYSTEM_WORLD_SELECTION,
  SYSTEM_WORLD_SCHEMA,
  parseContextSelection,
  parseSystemWorldManifest,
  type SystemWorldContextSelection,
  type SystemWorldManifest,
  type SystemWorldResolution,
  type SystemWorldSource,
} from "./domain/system-world.js";
import { resolveSystemWorld as coreResolveSystemWorld, type SystemWorldSource } from "./domain/system-world.js";
import { nodeSystemWorldFiles } from "./adapters/node-system-world-files.js";

export function resolveSystemWorld(input: {
  contextRoot: string;
  selection: string;
  source: SystemWorldSource;
}) {
  return coreResolveSystemWorld({ ...input, files: nodeSystemWorldFiles });
}
