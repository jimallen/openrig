// workspaces-pocg.10.11: Pure AttentionNode DTO extracted from domain/types.ts.
import type { LogicalId } from "./logical-id.js";

export interface AttentionNode {
  logicalId: LogicalId;
  sessionName: string; // "" for a member that never got a session: a sentinel, not a name
  evidence?: string | undefined;
  reason: string;
}
