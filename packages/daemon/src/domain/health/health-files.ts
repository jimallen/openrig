import type { PathResolution } from "../files/files-ports.js";

/** Local evidence used by health diagnosis; filesystem failures remain visible to the caller. */
export interface HealthEvidenceFiles {
  readonly resolution: PathResolution;
  realPath(path: string): string;
  size(path: string): number;
  read(path: string): Uint8Array;
  proofEntries(path: string): Array<{ name: string; isFile: boolean }>;
}

/** The current policy and its append-only history are one health persistence boundary. */
export interface HealthPolicyFiles {
  read(): string | undefined;
  publish(id: string, history: string, policy: string): void;
}

/** Checkpoint names, contents and their append-only history belong to health. */
export interface HealthCheckpointFiles {
  exists(file: string): boolean;
  directoryExists(): boolean;
  names(): string[];
  read(file: string): string;
  publish(id: string, file: string, history: string, current: string): void;
}
