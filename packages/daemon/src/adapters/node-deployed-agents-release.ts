import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import nodePath from "node:path";
import { agentsReleaseIdOf, personaDigestOf, type CurrentPersona, type DeployedAgentsRelease } from "../domain/persona-release-drift.js";

/** Injectable filesystem operations make a release switch during the read testable. */
export interface DeployedReleaseFiles {
  realpath(path: string): string;
  readFile(path: string): Uint8Array;
}
const nodeFiles: DeployedReleaseFiles = { realpath: realpathSync, readFile: readFileSync };

/** Resolve current once, then read the persona from that immutable release. */
export class NodeDeployedAgentsRelease implements DeployedAgentsRelease {
  private readonly currentPath: string;
  private readonly files: DeployedReleaseFiles;
  constructor(currentPath: string, files: DeployedReleaseFiles = nodeFiles) {
    this.currentPath = currentPath;
    this.files = files;
  }

  readCurrentPersona(relativePath: string): CurrentPersona {
    if (nodePath.isAbsolute(relativePath)) return { kind: "unknown", reason: "persona path outside release" };
    try {
      const parent = this.files.realpath(nodePath.dirname(this.currentPath));
      const root = this.files.realpath(this.currentPath);
      if (root === nodePath.join(parent, nodePath.basename(this.currentPath))) return { kind: "unknown", reason: "current release pointer is not a release link" };
      const releaseId = agentsReleaseIdOf(nodePath.basename(root));
      if (nodePath.dirname(root) !== parent || !releaseId) return { kind: "unknown", reason: "current release outside release root" };
      const target = this.files.realpath(nodePath.resolve(root, relativePath));
      const relative = nodePath.relative(root, target);
      if (relative === "" || relative === ".." || relative.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(relative)) {
        return { kind: "unknown", reason: "persona path outside release" };
      }
      const content = this.files.readFile(target);
      const digest = personaDigestOf(createHash("sha256").update(content).digest("hex"));
      return digest ? { kind: "known", releaseId, digest, realpath: target } : { kind: "unknown", reason: "persona digest unavailable" };
    } catch { return { kind: "unknown", reason: "current release or persona unreadable" }; }
  }
}
