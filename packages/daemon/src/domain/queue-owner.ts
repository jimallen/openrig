import type Database from "better-sqlite3";
import { findLatestSessionNameMatch } from "./latest-session-name-match.js";
import type { NodeId } from "./node-id.js";

/** The durable session→node binding (the session-registry precedent: latest sessions row
 *  for the canonical name). Canonical session names (dash form, `review-r2@rig`) and node
 *  logical ids (dotted form, `review.r2`) are INDEPENDENT identities — the live fleet has
 *  zero cases where they match — so resolution NEVER string-converts between them. */
export function resolveSessionNodeId(db: Database.Database, session: string): NodeId | null {
  return findLatestSessionNameMatch(db, session)?.node_id ?? null;
}

/** Resolve only from topology facts; an unbound destination or absent parent has no recovery owner. */
export function recoveryOwnerFromFacts(nodeId: NodeId | null, parentSession: string | null): string | null {
  return nodeId === null ? null : parentSession;
}
