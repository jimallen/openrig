import { realpathSync } from "node:fs";
import nodePath from "node:path";
import { agentsReleaseIdOf, personaDigestOf, type PersonaDeliveryEvidence } from "../domain/persona-release-drift.js";

/** Classifies the already-delivered digest without reading the role bytes a second time. */
export class NodePersonaDeliveryEvidence implements PersonaDeliveryEvidence {
  private readonly currentPath: string;
  constructor(currentPath: string) {
    this.currentPath = currentPath;
  }
  fromDelivered(delivered: { absolutePath: string; realPath: string; digest: string }): ReturnType<PersonaDeliveryEvidence["fromDelivered"]> {
    try {
      const root = realpathSync(nodePath.dirname(this.currentPath));
      // The adapter's guarded read bound this path to the exact delivered bytes.
      // Never resolve the typed file path after delivery: current may have moved.
      const real = delivered.realPath;
      if (!nodePath.isAbsolute(real) || nodePath.resolve(real) !== real) return null;
      const parts = nodePath.relative(root, real).split(nodePath.sep);
      if (parts[0] === nodePath.basename(this.currentPath)) return null;
      const releaseId = agentsReleaseIdOf(parts[0] ?? "");
      const digest = personaDigestOf(delivered.digest);
      if (!releaseId || !digest || parts.length < 2 || parts.some(part => part === ".." || part === "")) return null;
      return { roleRealpath: real, releaseId, relativePath: parts.slice(1).join("/"), digest };
    } catch { return null; }
  }
}
