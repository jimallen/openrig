// Frozen base 99a0ea975 SQL-and-policy oracle for ij3o parity; test use only.
import type { SessionRecords } from "../../src/domain/session-records.js";
import type Database from "better-sqlite3";
import { captureSkippingUnreadable, type SnapshotCapture } from "../../src/domain/snapshot-capture.js";
import { absentSeatResumeHistory, inheritResumeIdentityBehindFailedLaunches, resolveActiveOccupantRow, resolveActiveSnapshotSession, resolveRehydrateOccupant } from "../../src/domain/active-occupant.js";
import { markDeliberateStops, readFreshOccupantRelations } from "../../src/domain/fresh-occupant-relation.js";
import type { RigWithRelations } from "../../src/domain/types.js";
import { isRestoreUsableSnapshot, type Snapshot } from "../../src/domain/snapshot-repository.js";
import type { NodeId } from "../../src/domain/node-id.js";
import type { RigEventLog } from "../../src/domain/rig-event-log.js";

export interface CurrentStateRehydrateEligibility {
  ok: boolean;
  blockers: string[];
}

/**
 * A crash snapshot remains trustworthy only while it names every occupant that
 * durable current state still identifies as active. Boot reconciliation turns
 * rows detached after abrupt substrate loss, so detached rows must participate:
 * a different session id or native resume identity is positive evidence that
 * the snapshot belongs to an older occupant. Ambiguous current state is also
 * not permission to revive a historical occupant; current-state capture
 * preserves the ambiguity and restore refuses it explicitly.
 */
export function snapshotMatchesCurrentOccupants(
  db: Database.Database,
  events: RigEventLog,
  rig: RigWithRelations,
  snapshot: Snapshot,
  occupants: Pick<SessionRecords, "currentGenerationsOfRig">,
): boolean {
  if (rig.nodes.length === 0) return true;
  if (!isRestoreUsableSnapshot(snapshot)) return false;
  const rows = db.prepare(
    `SELECT s.id, s.node_id AS nodeId, s.status,
            s.resume_type AS resumeType, s.resume_token AS resumeToken,
            s.startup_status AS startupStatus, s.startup_completed_at AS startupCompletedAt, s.fresh_start AS freshStart,
            s.intentionally_stopped AS stopMark
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       WHERE n.rig_id = ?`
  ).all(rig.rig.id) as {
    id: string;
    nodeId: NodeId;
    status: string;
    resumeType: string | null;
    resumeToken: string | null;
    startupStatus: string | null;
    startupCompletedAt: string | null;
    freshStart: number | null;
    stopMark: number | null;
  }[];

  const recorded = readFreshOccupantRelations(occupants, events, rig.rig.id);
  // A clean down exits the fresh occupant without revoking its relation.
  // Keep that row for snapshot comparison, but exclude unrelated exited history.
  // OF-255: a row a LATER deliberate stop of the same seat ended behind is not the seat's occupant (the capture drops it too).
  const stops = rows.filter((row) => row.status === "exited" && row.stopMark === 1);
  const candidates = rows.filter((row) => row.status !== "superseded" && (row.status !== "exited" || recorded[row.nodeId] === row.id)
    && !(row.status !== "exited" && stops.some((stop) => stop.nodeId === row.nodeId && stop.id > row.id)));
  for (const node of rig.nodes) {
    const current = resolveActiveOccupantRow(candidates, Object.prototype.hasOwnProperty.call(recorded, node.id) ? recorded : undefined, node.id);
    if (current.kind === "none") continue;
    const captured = resolveActiveSnapshotSession(snapshot.data, node.id);
    // OF-263: a seat whose occupant is ambiguous now AND was recorded ambiguous names no conversation to revive: restore fails
    // that seat on its own, so it cannot make the snapshot stale for the other seats. An ambiguous present against a snapshot that
    // names an occupant is still positive evidence that the snapshot is not about the current state.
    if (current.kind === "ambiguous") {
      if (captured.kind === "ambiguous") continue;
      return false;
    }
    // OF-255: the seat's fresh successor was stopped before the snapshot, which recorded the seat with no occupant and kept
    // the stopped successor's row (status exited). That is the same fact current state holds (a stopped seat, occupant of
    // record X): a match. A snapshot that does not carry that exact row never matches this way.
    // Nothing live may be newer than the stopped successor (the capture keeps that contradiction loud too), so a newer row
    // of the same seat, even one written without a new tenure generation, never lets an `absent` snapshot match.
    if (captured.kind === "none" && current.session.status === "exited"
      && !candidates.some((row) => row.nodeId === node.id && row.status !== "exited" && row.id > current.session.id)
      && snapshot.data.sessions.some((row) => row.id === current.session.id && row.status === "exited")) continue;
    // The snapshot resolves the occupant's resume identity through its whole history (a failed launch that
    // never reached ready inherits its predecessor's). The candidates above drop that history, so resolve
    // the current row's identity the same way, over every row the node has.
    const currentSession = inheritResumeIdentityBehindFailedLaunches(current.session, rows);
    if (
      captured.kind !== "resolved"
      || captured.session.id !== currentSession.id
      || (captured.session.resumeType ?? null) !== currentSession.resumeType
      || (captured.session.resumeToken ?? null) !== currentSession.resumeToken
    ) {
      return false;
    }
  }
  return true;
}

/** The blocker for a rig none of whose judged seats has a session that is not exited or superseded. */
export const NO_PERSISTED_SESSIONS = "rig has no persisted sessions to rehydrate";

/**
 * Determines whether current persisted DB state is sufficient to synthesize a
 * restore snapshot after volatile runtime state (tmux) disappeared.
 *
 * This is intentionally conservative. It does not claim provider continuity by
 * itself; it only says the existing restore orchestrator has enough persisted
 * input to attempt a normal restore from an on-demand snapshot.
 */
export function assessCurrentStateRehydrateEligibility(
  db: Database.Database,
  events: RigEventLog,
  rig: RigWithRelations,
  occupants: Pick<SessionRecords, "currentGenerationsOfRig">): CurrentStateRehydrateEligibility {
  const blockers: string[] = [];

  if (rig.nodes.length === 0) {
    blockers.push("rig has no nodes to rehydrate");
  }

  const sessions = db.prepare(
    `SELECT node_id, resume_token
       FROM sessions
       WHERE node_id IN (${rig.nodes.map(() => "?").join(",") || "NULL"})
         AND status NOT IN ('superseded', 'exited')
       ORDER BY id DESC`
  ).all(...rig.nodes.map((node) => node.id)) as { node_id: NodeId; resume_token: string | null }[];

  if (rig.nodes.length > 0 && sessions.length === 0) {
    blockers.push(NO_PERSISTED_SESSIONS);
  }

  const sessionByNode: Map<string, { resume_token: string | null }[]> = new Map();
  for (const session of sessions) {
    const rows = sessionByNode.get(session.node_id) ?? [];
    rows.push(session);
    sessionByNode.set(session.node_id, rows);
  }

  // OF-260: the seat the capture records as having NO occupant (its fresh successor was stopped, or a deliberate stop came after
  // its last live row) and whose history holds a resume token is stopped for a decision by restore, which starts nothing in
  // it. It needs no startup context or live token, so it cannot make the rig ineligible. The rule is the capture's own.
  const allRows = db.prepare(
    `SELECT s.id, s.node_id AS nodeId, s.status, s.resume_type AS resumeType, s.resume_token AS resumeToken,
            s.restore_policy AS restorePolicy, s.intentionally_stopped AS stopMark
       FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ?`,
  ).all(rig.rig.id) as { id: string; nodeId: NodeId; status: string; resumeType: string | null; resumeToken: string | null; restorePolicy: string; stopMark: number | null }[];
  const stoppedIds = new Set(allRows.filter((row) => row.status === "exited" && row.stopMark === 1).map((row) => row.id));
  const occupantRows = markDeliberateStops(allRows, stoppedIds);
  const recorded = readFreshOccupantRelations(occupants, events, rig.rig.id);
  // OF-263: likewise a seat whose occupant is ambiguous: restore fails that seat before starting anything in it.
  const startsNothing = (nodeId: NodeId): boolean => {
    const occupant = resolveRehydrateOccupant(occupantRows, nodeId, recorded);
    return occupant.kind === "ambiguous" || (occupant.kind === "none" && absentSeatResumeHistory(allRows, nodeId) !== null);
  };

  for (const node of rig.nodes) {
    const runtime = node.runtime ?? "";
    const isAgentRuntime = runtime.length > 0 && runtime !== "terminal";
    const hasStartupContext = !!db.prepare(
      "SELECT 1 FROM node_startup_context WHERE node_id = ? LIMIT 1"
    ).get(node.id);
    const hasResumeToken = (sessionByNode.get(node.id) ?? []).some((session) =>
      typeof session.resume_token === "string" && session.resume_token.length > 0
    );

    if (node.podId && !hasStartupContext) {
      blockers.push(`node ${node.logicalId} is pod-aware but has no persisted startup context`);
      continue;
    }

    if (isAgentRuntime && !hasStartupContext && !hasResumeToken && !startsNothing(node.id)) {
      blockers.push(`node ${node.logicalId} has runtime ${runtime} but no startup context or resume token`);
    }
  }

  return { ok: blockers.length === 0, blockers };
}

/**
 * workspaces-sue — the snapshot a single-seat relaunch takes when the rig has no usable one (a seat stopped with `rig seat stop` in a
 * rig never taken down: only rig down snapshots). The rig as it is now, as the startup route has done since it was written
 * (auto-rehydrate): judged eligible for this one seat first, then captured. The capture reads the rig's rows and writes one
 * snapshot row and its event; it sends nothing to any seat and changes no session. Refused, with the eligibility blockers, when the
 * seat's current state cannot be captured faithfully.
 */
/** The outbound port captureCurrentStateForSeat reads a seat's session history through (SessionRecords implements it). */
export interface SeatSessionHistory {
  hasSessionHistory(nodeId: NodeId): boolean;
}

export function captureCurrentStateForSeat(
  db: Database.Database,
  events: RigEventLog,
  history: SeatSessionHistory,
  capture: Pick<SnapshotCapture, "captureSnapshot"> & { db?: Database.Database },
  rig: RigWithRelations,
  node: RigWithRelations["nodes"][number],
  occupants: Pick<SessionRecords, "currentGenerationsOfRig">): { ok: true; snapshot: Snapshot; warnings: string[] } | { ok: false; code: "startup_source_unavailable"; message: string } {
  const eligibility = assessCurrentStateRehydrateEligibility(db, events, { ...rig, nodes: [node] }, occupants);
  // A seat whose sessions have all ended (rig seat stop, a runner that exited) has nothing live to rehydrate, yet it is exactly the
  // seat a relaunch is for: its history is captured, and restore decides from it (resume, or ask for --fresh), starting nothing
  // otherwise. Only a seat with no session history at all is refused for having none.
  const hasHistory = history.hasSessionHistory(node.id);
  const blockers = eligibility.blockers.filter((blocker) => !(hasHistory && blocker === NO_PERSISTED_SESSIONS));
  if (blockers.length > 0) return { ok: false, code: "startup_source_unavailable", message: blockers.join("; ") };
  return { ok: true, ...captureSkippingUnreadable(capture, rig.rig.id, "auto-rehydrate") };
}
