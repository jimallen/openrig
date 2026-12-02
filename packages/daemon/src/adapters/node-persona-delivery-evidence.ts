import { realpathSync } from "node:fs";
import nodePath from "node:path";
import { agentsReleaseIdOf, personaDigestOf, type PersonaDeliveryEvidence } from "../domain/persona-release-drift.js";

/** Classifies the already-delivered digest without reading the role bytes a second time. */
export class NodePersonaDeliveryEvidence implements PersonaDeliveryEvidence {
  constructor(private readonly currentPath: string) {}
  fromDelivered(delivered: { absolutePath: string; digest: string }) {
    try {
      const root = realpathSync(nodePath.dirname(this.currentPath));
      const supplied = nodePath.resolve(delivered.absolutePath);
      const real = realpathSync(supplied);
      // Following `current` here could associate old delivered bytes with a new release.
      if (supplied !== real) return null;
      const parts = nodePath.relative(root, real).split(nodePath.sep);
      if (parts[0] === nodePath.basename(this.currentPath)) return null;
      const releaseId = agentsReleaseIdOf(parts[0] ?? "");
      const digest = personaDigestOf(delivered.digest);
      if (!releaseId || !digest || parts.length < 2 || parts.some(part => part === ".." || part === "")) return null;
      return { roleRealpath: real, releaseId, relativePath: parts.slice(1).join("/"), digest };
    } catch { return null; }
  }
}
