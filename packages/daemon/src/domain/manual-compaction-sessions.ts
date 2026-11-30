import type { NodeId } from "./node-id.js";

/** The latest seat a manual compaction request can target. */
export interface ManualCompactionSession {
  nodeId: NodeId;
  runtime: string | null;
  cwd: string | null;
}
export interface ManualCompactionSessions {
  find(sessionName: string): ManualCompactionSession | null;
}
