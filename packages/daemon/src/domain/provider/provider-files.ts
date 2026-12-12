import type { ReadResult } from "../files/files-ports.js";

/** Filesystem facts used to locate the Claude CLI; inaccessible paths return false. */
export interface ClaudeExecutableFiles {
  isExecutableFile(path: string): boolean;
}

/** Claude usage cache operations. Reads and listings propagate errors; a missing file has code ENOENT. */
export interface ClaudeUsageFiles {
  list(directory: string): string[];
  read(path: string): string;
  /** The file's text, or why there is none: nothing at the path (`absent`), or a refusal. */
  readResult(path: string): ReadResult<string>;
}

/** Codex profile names and seat registry only, each as read or why not: nothing there (`absent`), or a refusal with its code. */
export interface CodexAuthFiles {
  listProfileNames(directory: string): ReadResult<string[]>;
  readSeatRegistry(path: string): ReadResult<string>;
}
