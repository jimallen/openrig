// What a seat's last launch saved about its startup, asked in the domain's words (workspaces-pocg.9.5 R3b-1).
//
// The anchor is the node's saved startup context. This port answers only the question the role orientation asks: which
// files did the node's last startup resolve, and when was that record written. The persistence format (a JSON column)
// stays in the adapter, so no domain file holds a table name or a column name for it.

import type { NodeId } from "./node-id.js";

/** The files a node's saved startup context resolved, exactly as the record holds them (not yet validated), and when it was written. */
export interface SavedResolvedFiles {
  entries: unknown;
  /** The record's write time as stored, UTC text. It is the startup-context write or attempt, not a verified successful launch. */
  recordedAt: string;
}

export interface SavedStartupContexts {
  /**
   * The node's saved resolved files, or null when it has no saved startup context.
   * THROWS when a record exists but cannot be read or decoded: the caller decides what an unreadable record means.
   */
  resolvedFilesOf(nodeId: NodeId): SavedResolvedFiles | null;
}
