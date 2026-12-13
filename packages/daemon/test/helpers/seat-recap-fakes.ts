// workspaces-egy6.1 S3b: in-memory shelves for the seat recap and profile source ports. They keep the same promises as the node adapters
// (the contract tests run one table against both), so domain code can be driven without a disk.
import { MAX_RECAP_ARCHIVE_ATTEMPTS, RecapArchiveCollisionError, type RecapLayout, type RestorePendingMarkerSource, type SeatRecapShelf } from "../../src/domain/context-packs/seat-recap-ports.js";
import type { ProfileSourceShelf, SourceRead } from "../../src/domain/context-packs/profile-source-ports.js";
import type { Instant } from "../../src/domain/time-values.js";

/** Files keyed by absolute path, directories implied. `failArchive` makes the next publish fail while archiving, as a full disk would. */
export class FakeSeatRecapShelf implements SeatRecapShelf {
  readonly files: Map<string, string> = new Map();
  failArchive: Error | null = null;
  failPublish: Error | null = null;

  hasCurrent(seatDir: string, currentName: string): boolean {
    return this.files.has(`${seatDir}/${currentName}`);
  }

  chainFileNames(seatDir: string, chainDirName: string): string[] {
    const prefix = `${seatDir}/${chainDirName}/`;
    return [...this.files.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/")).map((k) => k.slice(prefix.length));
  }

  publishCurrent(seatDir: string, content: string, layout: RecapLayout): void {
    const current = `${seatDir}/${layout.currentName}`;
    const previous = this.files.get(current);
    let archivedAs: string | undefined;
    if (previous !== undefined) {
      if (this.failArchive) { const error = this.failArchive; this.failArchive = null; throw error; }
      for (let attempt = 1; ; attempt++) {
        const target = `${seatDir}/${layout.chainDirName}/${layout.archiveNameFor(attempt)}`;
        if (this.files.has(target)) {
          if (attempt >= MAX_RECAP_ARCHIVE_ATTEMPTS) throw new RecapArchiveCollisionError(seatDir);
          continue;
        }
        this.files.set(target, previous);
        archivedAs = target;
        break;
      }
    }
    if (this.failPublish) {
      const error = this.failPublish;
      this.failPublish = null;
      if (archivedAs) this.files.delete(archivedAs);
      throw error;
    }
    this.files.set(current, content);
  }
}

export class FakeRestorePendingMarkers implements RestorePendingMarkerSource {
  readonly texts: Map<string, string> = new Map();
  read(markerPath: string): string | null {
    return this.texts.get(markerPath) ?? null;
  }
}

/** Source files keyed by absolute path. `links` maps a path to the target it points at; a link whose target is not a file is dangling. `roots` are the existing directories. */
export class FakeProfileSourceShelf implements ProfileSourceShelf {
  readonly files: Map<string, string> = new Map();
  readonly links: Map<string, string> = new Map();
  readonly roots: Set<string> = new Set();
  readonly modified: Map<string, Instant> = new Map();

  read(path: string, root: string): SourceRead {
    const target = this.links.get(path) ?? path;
    const text = this.files.get(target);
    if (text !== undefined) return { kind: "text", text };
    if (this.links.has(path)) return { kind: "failed", entry: "dangling-link", rootIsDirectory: this.roots.has(root), message: `ENOENT: no such file or directory, open '${path}'` };
    return { kind: "failed", entry: "missing", rootIsDirectory: this.roots.has(root), message: `ENOENT: no such file or directory, open '${path}'` };
  }

  realLocation(path: string): string | null {
    const target = this.links.get(path) ?? path;
    return this.files.has(target) || this.roots.has(target) ? target : null;
  }

  modifiedAt(path: string): Instant | undefined {
    return this.modified.get(path);
  }
}
