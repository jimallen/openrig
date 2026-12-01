import type { NodeId } from "./node-id.js";
import type { StoredTime } from "./time-values.js";
import type { SessionName } from "./session-name.js";
/** Runtime hint from fingerprinting */
import type { RuntimeHint } from "./runtime.js";
export type { RuntimeHint };

/** Confidence level of the runtime detection */
export type Confidence = "highest" | "high" | "medium" | "low";

/** Discovery session lifecycle status */
export type DiscoveryStatus = "active" | "vanished" | "claimed";

/** Origin of a managed session */
export type SessionOrigin = "launched" | "claimed";

/** A discovered (unmanaged) tmux session */
export interface DiscoveredSession {
  id: string;
  tmuxSession: SessionName;
  tmuxWindow: string | null;
  tmuxPane: string | null;
  pid: number | null;
  cwd: string | null;
  activeCommand: string | null;
  runtimeHint: RuntimeHint;
  confidence: Confidence;
  evidenceJson: string | null;
  configJson: string | null;
  status: DiscoveryStatus;
  claimedNodeId: NodeId | null;
  /** workspaces-pocg.15: stored times, minted by the adapter's row mapping. */
  firstSeenAt: StoredTime;
  lastSeenAt: StoredTime;
}
