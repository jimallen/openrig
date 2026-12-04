import { setOff } from "./active-occupant.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { SessionName } from "./session-name.js";

/** A session that may answer a name. The adapter retains the database's ordering. */
export interface SessionNameCandidate {
  id: string;
  nodeId: NodeId;
  sessionName: SessionName;
  /** Empty only for a legacy partial schema without topology. */
  rigId: RigId | "";
}

export interface SessionNameRigFact {
  rigId: RigId | "";
  name: string | null;
  archived: boolean;
}

/** A binding candidate, already ordered newest first by the store. */
export interface SessionBindingCandidate { nodeId: NodeId; archived: boolean }

/** The running native-delivery seat selected by the store in one read. */
export interface RunningSessionSeat { nodeId: NodeId; runtime: string | null }
/** The current registered session and pane frozen before a terminal absence probe. */
export interface SessionAbsenceTarget {
  sessionId: string;
  nodeId: NodeId;
  rigId: RigId;
  logicalId: import("./logical-id.js").LogicalId;
  sessionName: SessionName;
  pane: string | null;
}

/** Facts about a session's runtime, binding and current occupant. */
export interface SessionDeliveryMeta {
  runtime: string | null;
  attachmentType: string | null;
  nodeId: NodeId | null;
  bindingSession: string | null;
  pane: string | null;
  occupant: string | null;
  resumeToken: string | null;
  rotation: import("./native-process-lineage.js").ClaudeResumeRotation | null;
}

/** Session facts used to resolve a wake target, in lookup ordering. */
export interface WakeSessionFact {
  id: number;
  sessionName: SessionName;
  resumeToken: string | null;
  runtime: string | null;
  createdAt: import("./time-values.js").TimeText;
}

/** Questions anchored on a session name, its binding and the topology needed to interpret it. */
export interface SessionNameLookup {
  /** Transitional guard for readers that share a caller-owned SQLite transaction. */
  sharesConnectionWith(handle: unknown): boolean;
  matches(name: string): SessionNameCandidate[];
  wakeSessionsBySeat(seat: string): WakeSessionFact[];
  latest(name: string): SessionNameCandidate | null;
  /** Native inbox selection: running rows only, creation time then id descending, regardless of archive state. */
  newestRunningSeat(name: string): RunningSessionSeat | null;
  absenceTarget(name: string, node: NodeId): SessionAbsenceTarget | undefined;
  deliveryMeta(sessionId: string): SessionDeliveryMeta | undefined;
  /** Running native seat for one recorded node and session name. */
  runningSeatOnNode(name: string, node: NodeId): RunningSessionSeat | null;
  bindingNode(name: string): NodeId | null;
  running(name: string): boolean;
  runningSeat(name: string): string | null;
  composedSeats(rigName: string, seat: string): Array<{ nodeId: NodeId; archived: boolean }>;
  isNodeArchived(node: NodeId): boolean;
  rigFacts(matches: readonly SessionNameCandidate[]): SessionNameRigFact[];
}

/** A live rig answers before an archived one; null tells the edge to read the archived candidates. */
export function selectLiveSessionMatches(live: SessionNameCandidate[]): SessionNameCandidate[] | null {
  return live.length > 0 ? live : null;
}

/** The store provides candidates in its exact newest-first order. */
export function selectNewestSessionMatch(matches: readonly SessionNameCandidate[]): SessionNameCandidate | null {
  return matches[0] ?? null;
}

/** A rig is counted once even when several of its seats answer the same name. */
export function sessionNameRigIds(matches: readonly SessionNameCandidate[]): Array<RigId | ""> {
  return Array.from(new Set(matches.map((match) => match.rigId)));
}

/** A node is counted once even when several of its session rows answer. */
export function sessionNameNodeIds(matches: readonly SessionNameCandidate[]): NodeId[] {
  return Array.from(new Set(matches.map((match) => match.nodeId)));
}

/** The newest live binding answers; archived bindings are considered only if no live one exists. */
export function selectSessionBinding(candidates: readonly SessionBindingCandidate[]): NodeId | null {
  return (candidates.find((candidate) => !candidate.archived) ?? candidates[0])?.nodeId ?? null;
}

export function isRunningSessionStatus(status: string | undefined): boolean { return status === "running"; }
export function runningSeatIfLive(name: string, running: boolean): string | null { return running ? name : null; }

/** Explain ambiguous matches using facts supplied by the edge; this rule performs no I/O. */
export function renderSessionNameAmbiguity(name: string, matches: readonly SessionNameCandidate[], rigs: readonly SessionNameRigFact[]): string {
  const rigIds = sessionNameRigIds(matches);
  let archivedCount = 0;
  const candidates = rigIds.map((rigId) => {
    const rig = rigs.find((item) => item.rigId === rigId);
    const archived = rig?.archived ?? false;
    if (archived) archivedCount++;
    const nodeIds = Array.from(new Set(matches.filter((match) => match.rigId === rigId).map((match) => match.nodeId)));
    return `${rig?.name ?? "?"} (rig ${rigId}, node ${nodeIds.join(", ")}${archived ? ", archived" : ""})`;
  });
  const sameRig = rigIds.length === 1 && rigIds[0] !== "" && sessionNameNodeIds(matches).length > 1;
  const advice = sameRig
    ? "Multiple seats in the same rig answer this name; identify the intended seat by its node id."
    : archivedCount === candidates.length
    ? "Rig names may be identical, so tell them apart by rig id. Every candidate is already archived; "
      + `unarchive the one that should answer with ${setOff("rig unarchive <rigId>")} (a live rig answers before archived ones).`
    : "Rig names may be identical, so tell them apart by rig id. To resolve it, stop the rig that should not answer with "
      + `${setOff("rig down <rigId>")}, then archive it with ${setOff("rig archive <rigId>")} (or archive a running rig directly with ${setOff("rig archive <rigId> --force")}).`;
  return `Session '${name}' is ambiguous — found in rigs: ${candidates.join("; ")}. ${advice}`;
}
