import {
  compileProjectLifecycle as compileLifecycle,
  type LifecycleCompilation,
  type LifecycleGraphSource,
  type LifecycleSourceDigest,
  type ProjectLifecycleFiles,
} from "./domain/project-lifecycle-compiler.js";
import {
  validateMissionComposition as validateComposition,
  LifecycleManifestValidationError,
  type LifecycleManifestFiles,
  type LifecycleMissionMember,
} from "./domain/lifecycle-manifest.js";
import { nodeLifecycleFiles } from "./adapters/node-lifecycle-files.js";

export function compileProjectLifecycle(input: {
  missionPath: string;
  operationKey?: string;
  files?: ProjectLifecycleFiles;
}): LifecycleCompilation {
  return compileLifecycle({ ...input, files: input.files ?? nodeLifecycleFiles });
}

export function validateMissionComposition(
  mission: unknown,
  missionPath: string,
  files: LifecycleManifestFiles = nodeLifecycleFiles,
): LifecycleMissionMember[] {
  return validateComposition(mission, missionPath, files);
}

export {
  LifecycleManifestValidationError,
  type LifecycleCompilation,
  type LifecycleGraphSource,
  type LifecycleManifestFiles,
  type LifecycleMissionMember,
  type LifecycleSourceDigest,
  type ProjectLifecycleFiles,
};
