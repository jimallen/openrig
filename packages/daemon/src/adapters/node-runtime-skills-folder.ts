// workspaces-9a3bx: Node filesystem adapter for RuntimeSkillsFolderPort. Reads only directory/file metadata in the
// seat's runtime skills folder (.claude/skills on claude-code, .agents/skills on codex) and the S04 catalog ownership
// manifest through the guarded ProjectionFileOps port. Never reads skill file contents.
import { lstatSync, readdirSync, statSync } from "node:fs";
import nodePath from "node:path";
import type { RuntimeSkillsFolderPort, RuntimeSkillsFolderRead } from "../domain/seat-skill-drift.js";
import { readOwnedCatalogSkillIds, skillTargetRoot, type ProjectionFileOps } from "../domain/skill/skill-catalog.js";
import { NODE_PROJECTION_FILE_OPS } from "./skill-catalog-tree-reads.js";

export interface NodeRuntimeSkillsFsLike {
  lstatSync(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean };
  statSync(path: string): { isDirectory(): boolean; isFile(): boolean };
  readdirSync(path: string): string[];
}

const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function errnoCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const DEFAULT_FS: NodeRuntimeSkillsFsLike = {
  lstatSync: (p) => lstatSync(p),
  statSync: (p) => statSync(p),
  readdirSync: (p) => readdirSync(p),
};

export function createNodeRuntimeSkillsFolder(
  fsLike: NodeRuntimeSkillsFsLike = DEFAULT_FS,
  fileOps: ProjectionFileOps = NODE_PROJECTION_FILE_OPS,
): RuntimeSkillsFolderPort {
  return {
    readSkillsFolder({ runtime, cwd }): RuntimeSkillsFolderRead {
      const owned = readOwnedCatalogSkillIds(fileOps, runtime, cwd);
      if (!owned.ok) {
        return { kind: "unreadable", reason: owned.reason };
      }

      const skillsDir = skillTargetRoot(runtime, cwd);
      let lst: { isSymbolicLink(): boolean; isDirectory(): boolean };
      try {
        lst = fsLike.lstatSync(skillsDir);
      } catch (err) {
        const code = errnoCode(err);
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { kind: "ok", installed: [], ownedCatalogSkills: owned.ids };
        }
        return {
          kind: "unreadable",
          reason: `runtime skills folder ${skillsDir} could not be read (${code ?? errorMessage(err)})`,
        };
      }

      let rootIsDir = lst.isDirectory();
      if (lst.isSymbolicLink()) {
        try {
          rootIsDir = fsLike.statSync(skillsDir).isDirectory();
        } catch (err) {
          return {
            kind: "unreadable",
            reason: `runtime skills folder ${skillsDir} could not be resolved (${errnoCode(err) ?? errorMessage(err)})`,
          };
        }
      }

      if (!rootIsDir) {
        return {
          kind: "unreadable",
          reason: `runtime skills folder ${skillsDir} is not a directory`,
        };
      }

      let entries: string[];
      try {
        entries = fsLike.readdirSync(skillsDir);
      } catch (err) {
        return {
          kind: "unreadable",
          reason: `runtime skills folder ${skillsDir} could not be listed (${errnoCode(err) ?? errorMessage(err)})`,
        };
      }

      const installed: string[] = [];
      for (const name of entries) {
        const skillDir = nodePath.join(skillsDir, name);
        try {
          if (!fsLike.statSync(skillDir).isDirectory()) continue;
          if (fsLike.statSync(nodePath.join(skillDir, "SKILL.md")).isFile()) {
            installed.push(name);
          }
        } catch (err) {
          const code = errnoCode(err);
          if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") continue;
          return {
            kind: "unreadable",
            reason: `runtime skill entry ${skillDir} could not be inspected (${code ?? errorMessage(err)})`,
          };
        }
      }

      installed.sort(byBytes);
      return { kind: "ok", installed, ownedCatalogSkills: owned.ids };
    },
  };
}

export const nodeRuntimeSkillsFolder: RuntimeSkillsFolderPort = createNodeRuntimeSkillsFolder();
