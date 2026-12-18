import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { RigId } from "./rig-id.js";
import type { LogicalId } from "./logical-id.js";
import type { TimeText } from "./time-values.js";

/** Raw latest-session snapshot per node returned by storage (no context-monitoring eligibility filter). */
export interface LatestSeatSessionSnapshot {
  nodeId: NodeId;
  rigId: RigId;
  rigArchived: boolean;
  logicalId: LogicalId;
  sessionId: string;
  sessionName: SessionName | null;
  runtime: string | null;
  resumeToken: string | null;
  cwd: string | null;
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  status: string;
  startupCompletedAt: TimeText | null;
  bindingId: string | null;
  /** Raw binding attachment type as stored (null when no binding row exists). */
  bindingAttachmentType: string | null;
  bindingSession: string | null;
  bindingPane: string | null;
  bindingWindow: string | null;
  bindingUpdatedAt: TimeText | null;
  generationUuid: string | null;
  startupEventSeq: number | null;
}

export interface EligibleSession {
  nodeId: NodeId;
  rigId: RigId;
  logicalId: LogicalId;
  sessionId: string;
  sessionName: SessionName;
  runtime: string | null;
  resumeToken: string | null;
  cwd: string | null;
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  status: string;
  startupCompletedAt: TimeText | null;
  bindingId: string | null;
  /** Domain eligibility admits only tmux/hc; a missing binding defaults to tmux. */
  bindingAttachmentType: "tmux" | "hc";
  bindingSession: string | null;
  bindingPane: string | null;
  bindingWindow: string | null;
  bindingUpdatedAt: TimeText | null;
  generationUuid: string | null;
  startupEventSeq: number | null;
}

export interface SessionStartupRow {
  id: string;
  nodeId: NodeId;
  rigId: RigId;
  logicalId: LogicalId;
  startupStatus: string;
  status: string;
  runtime: string | null;
  resumeToken: string | null;
  tmuxPane: string | null;
  latestErrorPayload: string | null;
}

export interface SeatStartupFacts {
  latestSeatSessions(nodeId?: NodeId): LatestSeatSessionSnapshot[];
  latestSessionNamed(name: string): SessionStartupRow | undefined;
}
