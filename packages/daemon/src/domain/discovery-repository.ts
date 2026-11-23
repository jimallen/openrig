import type { DiscoveredSession, DiscoveryStatus, RuntimeHint, Confidence } from "./discovery-types.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

// workspaces-pocg.9 U5: the discovered-session records the daemon keeps for tmux sessions it found but did not launch, behind a port in the
// domain's words. The SQLite adapter is adapters/sqlite-discovery-repository.ts; this file holds no driver import.

export interface UpsertData {
  tmuxSession: SessionName;
  tmuxPane: string;
  tmuxWindow?: string;
  pid?: number;
  cwd?: string;
  activeCommand?: string;
  runtimeHint: RuntimeHint;
  confidence: Confidence;
  evidenceJson?: string;
  configJson?: string;
}

export interface DiscoveryRepository {
  /** Upsert by tmux identity: keep the id and first-seen time on a rescan, refresh the mutable fields. OF-154: a claim whose node was
   *  deleted holds nothing, so a rescan makes the record active again. */
  upsertDiscoveredSession(data: UpsertData): DiscoveredSession;
  markVanished(ids: string[]): void;
  markClaimed(id: string, nodeId: NodeId): void;
  releaseClaimByNodeId(nodeId: NodeId): void;
  /** OF-144: release only the discovery record of one tmux session the node claimed (an older adopted row's). */
  releaseClaimByNodeAndSession(nodeId: NodeId, tmuxSession: string): void;
  listDiscovered(status?: DiscoveryStatus): DiscoveredSession[];
  getDiscoveredSession(id: string): DiscoveredSession | null;
  getActiveIds(): string[];
  getByTmuxIdentity(tmuxSession: string, tmuxPane: string): DiscoveredSession | null;
  /**
   * TRANSITIONAL (U12d deletes it with the guards that call it): true when this repository writes through the given storage handle. The rig
   * lifecycle and the seat handover still open their own transaction and call the writes above inside it, which is atomic only on one
   * connection; their constructors and createApp refuse a repository for which this is false.
   */
  sharesConnectionWith(handle: unknown): boolean;
}
