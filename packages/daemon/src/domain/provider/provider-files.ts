/** Filesystem facts used to locate the Claude CLI; inaccessible paths return false. */
export interface ClaudeExecutableFiles {
  isExecutableFile(path: string): boolean;
}

/** Claude usage cache operations. Reads and listings propagate errors; a missing file has code ENOENT. */
export interface ClaudeUsageFiles {
  list(directory: string): string[];
  read(path: string): string;
}

/** Codex profile names and seat registry only. Errors propagate; a missing entry has code ENOENT. */
export interface CodexAuthFiles {
  listProfileNames(directory: string): string[];
  readSeatRegistry(path: string): string;
}
