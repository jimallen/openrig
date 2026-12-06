import type { PathResolution } from "../files/files-ports.js";
import type { ProtectedPathsInput } from "../files/path-safety.js";

/** Local evidence used by health diagnosis; filesystem failures remain visible to the caller. */
export interface HealthEvidenceFiles {
  readonly resolution: PathResolution;
  readonly protectedPaths: ProtectedPathsInput;
  exists(path: string): boolean;
  isSymbolicLink(path: string): boolean;
  realPath(path: string): string;
  size(path: string): number;
  read(path: string): Uint8Array;
  /** A missing proof folder throws an error with code ENOENT; other failures propagate. */
  proofEntries(path: string): Array<{ name: string; isFile: boolean }>;
}

/** The current policy and its append-only history are one health persistence boundary. */
export interface HealthPolicyFiles {
  read(): string | undefined;
  publish(id: string, history: string, policy: string): void;
}

/** Checkpoint names are filenames relative to the checkpoint store, never absolute paths. */
export interface HealthCheckpointFiles {
  exists(file: string): boolean;
  directoryExists(): boolean;
  names(): string[];
  read(file: string): string;
  publish(id: string, file: string, history: string, current: string): void;
}
