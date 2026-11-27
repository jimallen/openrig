// workspaces-egy6.1 S3 (HEX-001): the policies context reaches the disk only through these two ports, named in its own words.
// A node adapter (adapters/node-policy-sources.ts) implements them; the composition root hands them to the watchdog policy engine.

/** Where an artifact pool's files are listed and read. */
export interface ArtifactPoolSource {
  /** Every regular file under `rootDir`, sorted by path; descends into directories when `recursive`.
   *  A pool directory that does not exist is an empty pool. Any other failure to list is thrown. */
  listFiles(rootDir: string, recursive: boolean): string[];
  /** Whether `path` is a regular file right now; a path that cannot be inspected is not one. */
  isRegularFile(path: string): boolean;
  /** The file's text, or null when it cannot be read. */
  readText(path: string): string | null;
}

/** How large the file a watchdog job watches is, in bytes. A file that cannot be measured is thrown, as the engine reports it. */
export interface WatchedFileMeter {
  sizeOf(path: string): number;
}
