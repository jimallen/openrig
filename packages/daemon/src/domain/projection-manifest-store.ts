import type { StoredTime, TimeText } from "./time-values.js";

export interface ProjectionManifestEntry {
  targetPath: string;
  lastHash: string;
  writtenAt: StoredTime;
  sourceSpec: string | null;
  category: string | null;
}

/** Records the last projection, so operator edits are protected from overwrite. */
export interface ProjectionManifest {
  record(entry: { targetPath: string; lastHash: string; writtenAt: TimeText; sourceSpec?: string | null; category?: string | null }): void;
  get(targetPath: string): ProjectionManifestEntry | null;
  forget(targetPath: string): void;
  lastHash(targetPath: string): string | null;
  /** False when the manifest cannot be read; never throws. */
  isReadable(): boolean;
  /** Transitional guard for a collaborator of the same database-backed instantiator. */
  sharesConnectionWith(handle: unknown): boolean;
}
