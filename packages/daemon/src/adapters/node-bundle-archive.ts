import * as tar from "tar";
import type { ArchiveEntry, ArchiveEntryKind, BundleArchiveStore } from "../domain/bundle/bundle-ports.js";

// The tar adapter of the bundle context's BundleArchiveStore (workspaces-egy6.1). tar's own entry-type vocabulary stops here: the domain
// sees ArchiveEntryKind. Every tar type the bundle does not name maps to "other", which the domain judges by path alone.

const KIND_BY_TAR_TYPE: Readonly<Record<string, ArchiveEntryKind>> = {
  File: "file",
  OldFile: "file",
  ContiguousFile: "file",
  Directory: "directory",
  SymbolicLink: "symlink",
  Link: "hardlink",
  FIFO: "fifo",
  CharacterDevice: "character-device",
  BlockDevice: "block-device",
};

export function archiveEntryKind(tarType: string | undefined): ArchiveEntryKind {
  return (tarType !== undefined ? KIND_BY_TAR_TYPE[tarType] : undefined) ?? "other";
}

export class NodeBundleArchiveStore implements BundleArchiveStore {
  async create(input: { stagingDir: string; archivePath: string; entries: readonly string[]; modifiedTime: Date }): Promise<void> {
    await tar.create(
      {
        gzip: { level: 9 },
        file: input.archivePath,
        cwd: input.stagingDir,
        portable: true, // Omits machine-specific owner metadata
        mtime: input.modifiedTime,
      },
      [...input.entries],
    );
  }

  async listEntries(archivePath: string): Promise<readonly ArchiveEntry[]> {
    const entries: ArchiveEntry[] = [];
    await tar.list({
      file: archivePath,
      onReadEntry: (entry) => { entries.push({ path: entry.path, kind: archiveEntryKind(entry.type) }); },
    });
    return entries;
  }

  async extract(input: { archivePath: string; outputDir: string; accept: (entry: ArchiveEntry) => boolean }): Promise<void> {
    await tar.extract({
      file: input.archivePath,
      cwd: input.outputDir,
      filter: (entryPath, entry) => {
        // Defence in depth, kept in the adapter: a symbolic link is never written, whatever the caller accepts.
        // (The check this replaces looked for an isSymbolicLink() method that tar's filter entry does not have, so it never fired.)
        const type = "type" in entry ? (entry as { type?: string }).type : undefined;
        const kind = archiveEntryKind(type);
        if (kind === "symlink") return false;
        return input.accept({ path: entryPath, kind });
      },
    });
  }
}
