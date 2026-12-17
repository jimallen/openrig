import type { RigId } from "./rig-id.js";
import { isRestoreUsableSnapshot, summarizeSnapshot, type RestoreSnapshotSelectionOutcome, type RestoreUsableSnapshot, type Snapshot } from "./snapshot-repository.js";

/** A stored capture and its validated time and insertion position, supplied by a repository. */
export interface RestoreSourceCandidate {
  readonly id: string;
  readonly rigId: RigId;
  readonly snapshot: Snapshot | null;
  readonly createdAtMs: number | null;
  readonly insertionOrder: number;
}

/** A source selected before a concurrent prune, retaining its adapter-validated time. */
export interface AutomaticRestoreSource {
  readonly snapshot: RestoreUsableSnapshot;
  readonly createdAtMs: number | null;
}

function usable(candidate: RestoreSourceCandidate): candidate is RestoreSourceCandidate & { snapshot: RestoreUsableSnapshot } {
  return candidate.snapshot !== null && isRestoreUsableSnapshot(candidate.snapshot);
}

/** Preserve the repository port's stored-text ordering for valid captures. The
 * spelling is also what a restore selection displays; equal text uses insertion order. */
function storedOrder(left: RestoreSourceCandidate & { snapshot: RestoreUsableSnapshot }, right: RestoreSourceCandidate & { snapshot: RestoreUsableSnapshot }): number {
  if (left.snapshot.createdAt !== right.snapshot.createdAt) return left.snapshot.createdAt > right.snapshot.createdAt ? -1 : 1;
  return right.insertionOrder - left.insertionOrder;
}

function crashInsurance(candidate: RestoreSourceCandidate): number {
  return candidate.snapshot?.kind === "auto-pre-down" || candidate.snapshot?.kind === "auto-periodic" ? 1 : 0;
}

function hasReadableTime(candidate: RestoreSourceCandidate): boolean {
  return candidate.createdAtMs !== null && Number.isFinite(candidate.createdAtMs);
}

function readableTimeFirst(left: RestoreSourceCandidate, right: RestoreSourceCandidate): number {
  return Number(hasReadableTime(right)) - Number(hasReadableTime(left));
}

/** Prefer a readable usable crash-insurance capture, then other readable kinds; unreadable times are last resort. */
export function latestRestoreSource(candidates: readonly RestoreSourceCandidate[]): RestoreUsableSnapshot | null {
  const ranked = candidates.filter(usable).sort((left, right) =>
    readableTimeFirst(left, right) || crashInsurance(right) - crashInsurance(left) || storedOrder(left, right));
  return ranked[0]?.snapshot ?? null;
}

/** Exact-source refusals and the chronology warning are restore policy, independent of how captures are stored. */
export function selectRestoreSource(
  rigId: RigId,
  candidates: readonly RestoreSourceCandidate[],
  requestedId: string | undefined,
  requested: RestoreSourceCandidate | undefined,
  automaticSource: AutomaticRestoreSource | null,
  nowMs: number,
): RestoreSnapshotSelectionOutcome {
  let snapshot: RestoreUsableSnapshot;
  if (requestedId) {
    if (!requested) return { ok: false, code: "snapshot_not_found", message: `Snapshot ${requestedId} not found` };
    if (requested.rigId !== rigId) return { ok: false, code: "snapshot_wrong_rig", message: `Snapshot ${requestedId} belongs to rig ${requested.rigId}, not ${rigId}` };
    if (!usable(requested)) return { ok: false, code: "snapshot_unusable", message: `Snapshot ${requestedId} is not structurally restore-usable` };
    snapshot = requested.snapshot;
  } else {
    if (!automaticSource) return { ok: false, code: "no_usable_snapshot", message: `No usable snapshot for rig ${rigId}` };
    snapshot = automaticSource.snapshot;
  }

  const storedOrderCandidates = candidates.filter(usable).sort((left, right) => readableTimeFirst(left, right) || storedOrder(left, right));
  const chosenIndex = storedOrderCandidates.findIndex((candidate) => candidate.id === snapshot.id);
  // A pruner can remove the selected row between reads. Without its insertion
  // position, a readable source outranks an unreadable one; two readable
  // sources need a strictly later moment to establish which is newer.
  const chosenMs = requestedId ? requested?.createdAtMs ?? null : automaticSource?.createdAtMs ?? null;
  const newer = chosenIndex < 0
    ? storedOrderCandidates.find((candidate) => hasReadableTime(candidate) && (chosenMs === null || (Number.isFinite(chosenMs) && candidate.createdAtMs !== null && candidate.createdAtMs > chosenMs)))
    : storedOrderCandidates.slice(0, chosenIndex)[0];
  const mode = requestedId ? "explicit" as const : "automatic" as const;
  return {
    ok: true,
    snapshot,
    selection: {
      ...summarizeSnapshot(snapshot, nowMs),
      mode,
      rationale: mode === "explicit"
        ? "operator selected this exact restore-usable snapshot"
        : "automatic crash-insurance ranking prefers readable captures, then auto-pre-down/auto-periodic, then newest usable",
      newerUsableAlternative: newer ? summarizeSnapshot(newer.snapshot, nowMs) : null,
    },
  };
}
