// workspaces-43k2.78 (U2, F210): Pure domain policy for tmux-session ownership
// and OF-68 F9 / workspaces-5rq6 release-preservation safety.
//
// Owns:
//   - binding-over-session precedence,
//   - seat / group exclusion (`seat` + `excludeNodeIds`),
//   - archived-rig filtering (`ignoreArchived`),
//   - inactive-status filtering (`isInactiveSessionStatus`), and
//   - OF-68 F9 / workspaces-5rq6 `countReleased` preservation: a released adopted
//     (`origin = 'claimed'`) row still holds its tmux session name while parked
//     (`detached`) or after being `superseded`, until a newer session row carries
//     the same name (`createdAt` then `sessionId` tiebreak).

import type { NodeId } from "./node-id.js";
import { isInactiveSessionStatus } from "./session-status.js";
import type {
  OwnerLookup,
  SessionOwner,
  SessionOwnershipCandidates,
  SessionOwnershipSessionRow,
  SessionRecords,
} from "./session-records.js";

function hasNewerSessionRow(
  candidate: SessionOwnershipSessionRow,
  allSessions: readonly SessionOwnershipSessionRow[],
): boolean {
  return allSessions.some(
    (newer) =>
      newer.createdAt > candidate.createdAt ||
      (newer.createdAt === candidate.createdAt && newer.sessionId > candidate.sessionId),
  );
}

function sessionRowHoldsName(
  row: SessionOwnershipSessionRow,
  allSessions: readonly SessionOwnershipSessionRow[],
  countReleased: boolean,
): boolean {
  if (!isInactiveSessionStatus(row.status)) {
    return true;
  }
  if (!countReleased || row.origin !== "claimed") {
    return false;
  }
  if (row.status === "detached") {
    return true;
  }
  return row.status === "superseded" && !hasNewerSessionRow(row, allSessions);
}

/** Pure ownership decision over raw candidate binding and session rows for one tmux session name. */
export function decideSessionOwnerOtherThan(
  candidates: SessionOwnershipCandidates,
  seat: NodeId,
  opts?: OwnerLookup,
): SessionOwner | null {
  const excluded: ReadonlySet<string> = new Set([seat, ...(opts?.excludeNodeIds ?? [])]);
  const ignoreArchived = opts?.ignoreArchived === true;
  const countReleased = opts?.countReleased === true;

  for (const binding of candidates.bindings) {
    if (excluded.has(binding.nodeId)) continue;
    if (ignoreArchived && binding.rigArchived) continue;
    return {
      nodeId: binding.nodeId,
      logicalId: binding.logicalId,
      rigName: binding.rigName,
      rigId: binding.rigId,
    };
  }

  for (const session of candidates.sessions) {
    if (excluded.has(session.nodeId)) continue;
    if (ignoreArchived && session.rigArchived) continue;
    if (!sessionRowHoldsName(session, candidates.sessions, countReleased)) continue;
    return {
      nodeId: session.nodeId,
      logicalId: session.logicalId,
      rigName: session.rigName,
      rigId: session.rigId,
    };
  }

  return null;
}

/** Query raw binding/session candidates from `SessionRecords` and apply the domain ownership policy. */
export function findSessionOwnerOtherThan(
  records: Pick<SessionRecords, "bindingsAndSessionsForName">,
  sessionName: string,
  seat: NodeId,
  opts?: OwnerLookup,
): SessionOwner | null {
  return decideSessionOwnerOtherThan(
    records.bindingsAndSessionsForName(sessionName),
    seat,
    opts,
  );
}
