// workspaces-egy6.1 S3b (verify-qa N1, build-arch ruling 2026-11-28): the profile composer reads a LIBRARY atom from the shelf that
// holds the pack, and takes its provenance and failure classification from that same shelf, never from the host disk.
// This is the anti-corruption translation from the context-packs shelf (context-pack-ports.ts) into the profile's own words
// (profile-source-ports.ts). The composition root builds it over the ContextPackShelf instance the library service holds.
import type { ContextPackShelf } from "../domain/context-packs/context-pack-ports.js";
import { isPathWithinRoot } from "../domain/context-packs/pack-containment.js";
import type { ProfileSourceShelf, SourceRead } from "../domain/context-packs/profile-source-ports.js";
import { instantOf, type Instant } from "../domain/time-values.js";

export class LibraryProfileSource implements ProfileSourceShelf {
  private readonly shelf: ContextPackShelf;
  constructor(shelf: ContextPackShelf) {
    this.shelf = shelf;
  }

  read(path: string, root: string): SourceRead {
    // workspaces-h07j: prove physical containment inside the pack BEFORE reading any bytes (fail closed).
    const realRoot = this.shelf.physicalLocation(root);
    const realPath = this.shelf.physicalLocation(path);
    if (realRoot === null || realPath === null) {
      const entry = this.shelf.entryAt(path);
      if (entry === "link-to-nothing") {
        return { kind: "failed", entry: "dangling-link", rootIsDirectory: false, message: `symlink target does not exist for ${path}` };
      }
      if (entry === "absent") {
        return { kind: "failed", entry: "missing", rootIsDirectory: this.shelf.entryAt(root) === "directory", message: `${path} does not exist` };
      }
      return {
        kind: "failed",
        entry: "unreadable",
        rootIsDirectory: false,
        message: realRoot === null
          ? `pack directory '${root}' physical location cannot be resolved — refusing to read '${path}' without proven pack containment`
          : `physical location of '${path}' cannot be resolved — refusing to read without proven pack containment`,
      };
    }
    if (!isPathWithinRoot(realRoot, realPath)) {
      return {
        kind: "failed",
        entry: "escapes-root",
        rootIsDirectory: false,
        realPath,
        rootRealPath: realRoot,
        message: `resolved target '${realPath}' lies outside pack '${realRoot}'`,
      };
    }
    try {
      return { kind: "text", text: this.shelf.readFileText(path) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const entry = this.shelf.entryAt(path);
      if (entry === "link-to-nothing") return { kind: "failed", entry: "dangling-link", rootIsDirectory: false, message };
      if (entry === "absent") return { kind: "failed", entry: "missing", rootIsDirectory: this.shelf.entryAt(root) === "directory", message };
      // A directory, or something present that does not read (a looping link, no permission).
      return { kind: "failed", entry: "unreadable", rootIsDirectory: false, message };
    }
  }

  realLocation(path: string): string | null {
    return this.shelf.physicalLocation(path);
  }

  modifiedAt(path: string): Instant | undefined {
    const facts = this.shelf.factsOf(path);
    if (facts === null || !Number.isFinite(facts.modifiedMs)) return undefined;
    const date = new Date(facts.modifiedMs);
    return Number.isNaN(date.getTime()) ? undefined : instantOf(date);
  }
}

export function createLibraryProfileSource(shelf: ContextPackShelf): ProfileSourceShelf {
  return new LibraryProfileSource(shelf);
}
