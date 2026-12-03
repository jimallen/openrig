import type { NodeId } from "../node-id.js";

/** Persistence facts used to discover a seat's native conversation. */
export interface ResumeTokenFacts {
  /** Latest matching session by the session-name lookup's live-first, descending-ID rule. */
  session(source: string): { nodeId: NodeId; resumeToken: string | null } | null;
  node(nodeId: NodeId): { runtime: string | null; cwd: string | null } | null;
  claudeContext(nodeId: NodeId): { sessionId: string | null; sessionName: string | null } | null;
  binding(nodeId: NodeId): { externalSessionName: string | null; attachmentType: string | null } | null;
  sharesConnectionWith(handle: unknown): boolean;
}
