import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

export type TranscriptSessionResolution =
  | { rigName: string; nodeId: NodeId; runtime: string | null }
  | { error: string; status: number };
export interface TranscriptSessions {
  resolve(sessionName: string): TranscriptSessionResolution;
  binding(nodeId: NodeId): { attachmentType: string | null; sessionName: SessionName | null } | null;
}
