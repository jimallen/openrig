// workspaces-egy6.1 S3: the node:fs adapter for the context-packs shelf (domain/context-packs/context-pack-ports.ts).
// The listing, the exclusive create, the publish order (members, manifest last) and the failure cleanup are the ones the domain ran before the move.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ContextPackShelf, NamespaceSegment, PackEntry, PackFileFacts, PackPlacement, PackPlacementResult, PackPlan, PackSourceRead, RootPlace,
} from "../domain/context-packs/context-pack-ports.js";
import { pathLocations, UnresolvablePathError } from "./os-resolved-path.js";

const codeOf = (err: unknown): unknown => (typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined);
const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

export interface NodeContextPackShelfOptions {
  /** Narrow test seam for the cleanup-on-write-failure contract: every member and the manifest are written through it. */
  writeFile?: (path: string, data: string | Buffer) => void;
}

export class NodeContextPackShelf implements ContextPackShelf {
  private readonly writeFile: (path: string, data: string | Buffer) => void;

  constructor(opts: NodeContextPackShelfOptions = {}) {
    this.writeFile = opts.writeFile ?? ((path, data) => { writeFileSync(path, data); });
  }

  rootPlace(rootPath: string): RootPlace {
    try {
      const { lexical, osResolved, divergent } = pathLocations(rootPath);
      return divergent ? { kind: "two", lexical, osResolved } : { kind: "one" };
    } catch (err) {
      // The reason code and the OS error, not the error's own sentence: the scan error already says the root cannot be resolved.
      if (err instanceof UnresolvablePathError) {
        return { kind: "unknowable", reason: `${err.reason}: ${err.cause instanceof Error ? err.cause.message : String(err.cause)}` };
      }
      throw err;
    }
  }

  rootExists(rootPath: string): boolean {
    return existsSync(rootPath);
  }

  subdirectoryNames(dir: string): string[] {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
  }

  hasManifest(dir: string): boolean {
    return existsSync(join(dir, "manifest.yaml"));
  }

  entryAt(path: string): PackEntry {
    let isLink: boolean;
    try {
      isLink = lstatSync(path).isSymbolicLink();
    } catch (err) {
      // Nothing at the path; any other lstat failure means something is there that cannot be inspected.
      return codeOf(err) === "ENOENT" ? "absent" : "present";
    }
    try {
      return statSync(path).isDirectory() ? "directory" : "present";
    } catch (err) {
      const code = codeOf(err);
      return isLink && (code === "ENOENT" || code === "ENOTDIR") ? "link-to-nothing" : "present";
    }
  }

  physicalLocation(dir: string): string | null {
    try {
      return realpathSync(dir);
    } catch {
      return null;
    }
  }

  readManifestText(packDir: string): string {
    return readFileSync(join(packDir, "manifest.yaml"), "utf-8");
  }

  readFileText(path: string): string {
    return readFileSync(path, "utf-8");
  }

  factsOf(path: string): PackFileFacts | null {
    try {
      const st = statSync(path);
      return { sizeBytes: st.size, modifiedMs: st.mtimeMs };
    } catch {
      return null;
    }
  }

  removePack(dir: string): void {
    rmSync(dir, { recursive: true, force: true });
  }

  sourceExists(path: string): boolean {
    return existsSync(path);
  }

  readSource(path: string): PackSourceRead {
    try {
      if (!statSync(path).isFile()) throw new Error("source is not a regular file");
      return { kind: "read", content: readFileSync(path) };
    } catch (err) {
      return { kind: "failed", message: asError(err).message };
    }
  }

  placementOf(path: string): PackPlacement {
    try {
      lstatSync(path);
      return "taken";
    } catch (err) {
      // ENOTDIR means an ancestor is a file; the namespace walk turns that into its structured refusal.
      if (codeOf(err) !== "ENOENT" && codeOf(err) !== "ENOTDIR") throw err;
      return "free";
    }
  }

  namespaceSegment(path: string): NamespaceSegment {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path);
    } catch (err) {
      if (codeOf(err) === "ENOENT") return "absent";
      throw err;
    }
    return stat.isSymbolicLink() || !stat.isDirectory() ? "link-or-other" : "directory";
  }

  placePack(dir: string, plan: PackPlan): PackPlacementResult {
    let created = false;
    try {
      mkdirSync(dirname(dir), { recursive: true });
      try {
        mkdirSync(dir);
        created = true;
      } catch (err) {
        if (codeOf(err) === "EEXIST") return { kind: "exists" };
        throw err;
      }
      for (const member of plan.members) this.writeFile(join(dir, member.relativePath), member.content);
      // Manifest last: only complete packs become discoverable.
      this.writeFile(join(dir, "manifest.yaml"), plan.manifestText);
      return { kind: "placed" };
    } catch (err) {
      if (created) rmSync(dir, { recursive: true, force: true });
      return { kind: "failed", error: asError(err) };
    }
  }
}

export function createNodeContextPackShelf(opts: NodeContextPackShelfOptions = {}): ContextPackShelf {
  return new NodeContextPackShelf(opts);
}
