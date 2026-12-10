import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { SessionName } from "./session-name.js";

/** Managed session identity used when recording or resolving a seat's activity. */
export interface ActivitySession {
  sessionId: string;
  rigId: RigId;
  nodeId: NodeId;
  sessionName: SessionName;
  runtime: string | null;
}

export interface AgentActivitySessions {
  resolve(input: { sessionName?: string | null | undefined; nodeId?: NodeId | null | undefined }): ActivitySession | null;
  newestIdOnNode(sessionName: SessionName, nodeId: NodeId): string | null;
}
