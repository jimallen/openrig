import fs from "node:fs";
import { makeOwnedTemp, removeOwnedTemp } from "@openrig/daemon/owned-temp";
import os from "node:os";
import nodePath from "node:path";
import {
  applyDeclaredConfigurationToYaml,
  authoredMappingFromYaml,
  checkDeclaredConfigurations,
  CONFIGURATIONS_FILE,
  ConfigurationError,
  listConfigurations,
  parseDeclaredConfigurations,
  resolveConfiguration,
  type ChosenConfiguration,
  type DeclaredConfigurationChoice,
  type DeclaredConfigurations,
  type DeclaredSeatConfiguration,
} from "@openrig/daemon/declared-configuration";

/**
 * Declared configurations (docs/reference/bundle-formats.md, bundle-configurations.v1): CLI
 * filesystem adapter over the pure domain model in `@openrig/daemon/declared-configuration`.
 * `stageConfiguration` is used by `rig bundle create` and GitHub bundle links; `rig up` passes
 * the choice directly to `/api/up` so the daemon transforms the YAML in memory without losing
 * the real `spec_source_path`, authored `cwd`, or `project_rig` semantics.
 */

export {
  applyDeclaredConfigurationToYaml,
  checkDeclaredConfigurations,
  CONFIGURATIONS_FILE,
  ConfigurationError,
  listConfigurations,
  parseDeclaredConfigurations,
  resolveConfiguration,
  type ChosenConfiguration,
  type DeclaredConfigurationChoice,
  type DeclaredConfigurations,
  type DeclaredSeatConfiguration,
};

/** Read configurations.yaml beside rig.yaml. Returns null when the bundle declares none. */
export function readDeclaredConfigurations(rigDir: string): DeclaredConfigurations | null {
  const file = nodePath.join(rigDir, CONFIGURATIONS_FILE);
  if (!fs.existsSync(file)) return null;
  return parseDeclaredConfigurations(fs.readFileSync(file, "utf-8"), file);
}

/** The runtime each member uses in rig.yaml as authored. */
export function authoredMapping(rigSpecPath: string): Record<string, string> {
  return authoredMappingFromYaml(fs.readFileSync(rigSpecPath, "utf-8"));
}

/**
 * Copy the rig folder to a new owned directory and apply the chosen runtime, profile, and
 * declared per-runtime model to every member whose runtime changes, so the author's folder is
 * never modified. Returns the copy's rig.yaml. Never silently drops an authored `model` pin.
 */
export function stageConfiguration(
  rigDir: string,
  rigSpecFile: string,
  declared: DeclaredConfigurations,
  chosen: ChosenConfiguration,
): { stagingDir: string; rigSpecPath: string } {
  const specInRig = nodePath.relative(rigDir, rigSpecFile);
  if (!specInRig || specInRig === ".." || specInRig.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(specInRig)) {
    throw new ConfigurationError(`${rigSpecFile} isn't inside the rig folder ${rigDir}, so a configuration can't be staged from it`);
  }
  // workspaces-42t: the caller removes stagingDir later; removeOwnedTemp takes only a directory made here.
  const stagingDir = makeOwnedTemp(nodePath.join(os.tmpdir(), "rig-configuration-"));
  try {
    fs.cpSync(rigDir, stagingDir, { recursive: true, dereference: true, filter: (src) => !/(^|[\\/])(\.git|node_modules)$/.test(src) });
    const rigSpecPath = nodePath.join(stagingDir, specInRig);
    const updated = applyDeclaredConfigurationToYaml(fs.readFileSync(rigSpecPath, "utf-8"), declared, chosen);
    // Replace rather than write in place, so the write can only ever land in the copy
    fs.rmSync(rigSpecPath, { force: true });
    fs.writeFileSync(rigSpecPath, updated);
    return { stagingDir, rigSpecPath };
  } catch (err) {
    removeOwnedTemp(stagingDir);
    if (err instanceof ConfigurationError) throw err;
    throw new ConfigurationError(`couldn't stage a copy of ${rigDir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
