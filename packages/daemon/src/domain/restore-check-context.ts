import type { SeatStartupRecords } from "./seat-startup-records.js";
import type { StartupRigNames } from "./rig-ref.js";
import type { ContinuityStates } from "./continuity-states.js";
import type { RuntimeAdapter } from "./runtime-adapter.js";
import type { SeatStartupSpecReader } from "./seat-startup-source.js";
import type { RestoreParityDeps, StartupContextProbeResult } from "./restore-check-service.js";
import type { RigWithRelations } from "./types.js";
import type { SessionRecords } from "./session-records.js";
import type { RigEventLog } from "./rig-event-log.js";
import type { NodeId } from "./node-id.js";
import { listedRefusalRemedy, predictListedSeatRefusals, startupToValidateForSeat } from "./fresh-seat-restore-decision.js";
import { liveSeatGateInputs, predictSeatStops } from "./restore-seat-gates.js";
import { activeOccupantAmbiguityError, deriveRehydrateOccupantsByNode } from "./active-occupant.js";
import { markDeliberateStops, readFreshOccupantRelations } from "./fresh-occupant-relation.js";

function parseStartupContextJsonField<T>(
  raw: string,
  fieldName: string,
  nodeId: NodeId,
): { ok: true; value: T } | { ok: false; evidence: string } {
  try {
    const parsed = JSON.parse(raw) as T;
    return { ok: true, value: parsed };
  } catch (err) {
    return {
      ok: false,
      evidence: `Persisted startup context JSON parse failed for node ${nodeId} field ${fieldName}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function probeStoredStartupContext(records: Pick<SeatStartupRecords, "restoreContextFields">, nodeId: NodeId): StartupContextProbeResult {
  try {
    const fields = records.restoreContextFields(nodeId);
    const row = fields && { projection_entries_json: fields.projectionText, resolved_files_json: fields.filesText, startup_actions_json: fields.actionsText, runtime: fields.runtime };

    if (!row) {
      return {
        status: "missing",
        evidence: `Persisted startup context missing for node ${nodeId}`,
      };
    }

    const resolvedFiles = parseStartupContextJsonField<unknown[]>(row.resolved_files_json, "resolved_files_json", nodeId);
    if (!resolvedFiles.ok) {
      return { status: "malformed", evidence: resolvedFiles.evidence };
    }
    if (!Array.isArray(resolvedFiles.value)) {
      return {
        status: "malformed",
        evidence: `Persisted startup context field resolved_files_json is not an array for node ${nodeId}`,
      };
    }

    const projectionEntries = parseStartupContextJsonField<unknown[]>(row.projection_entries_json, "projection_entries_json", nodeId);
    if (!projectionEntries.ok) {
      return { status: "malformed", evidence: projectionEntries.evidence };
    }
    if (!Array.isArray(projectionEntries.value)) {
      return {
        status: "malformed",
        evidence: `Persisted startup context field projection_entries_json is not an array for node ${nodeId}`,
      };
    }
    if (projectionEntries.value.some((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
      const candidate = entry as Record<string, unknown>;
      return typeof candidate["absolutePath"] !== "string" || candidate["absolutePath"].trim() === "";
    })) {
      return { status: "malformed", evidence: `Persisted startup context field projection_entries_json contains an invalid selection member for node ${nodeId}` };
    }

    const startupActions = parseStartupContextJsonField<unknown[]>(row.startup_actions_json, "startup_actions_json", nodeId);
    if (!startupActions.ok) {
      return { status: "malformed", evidence: startupActions.evidence };
    }
    if (!Array.isArray(startupActions.value)) {
      return {
        status: "malformed",
        evidence: `Persisted startup context field startup_actions_json is not an array for node ${nodeId}`,
      };
    }

    return {
      status: "ok",
      runtime: row.runtime,
      resolvedStartupFiles: resolvedFiles.value.flatMap((file) => {
        if (!file || typeof file !== "object") return [];
        const candidate = file as Record<string, unknown>;
        if (typeof candidate["absolutePath"] !== "string" || candidate["absolutePath"].trim() === "") return [];
        return [{
          absolutePath: candidate["absolutePath"].trim(),
          required: candidate["required"] !== false,
          path: typeof candidate["path"] === "string" ? candidate["path"] : null,
          deliveryHint: typeof candidate["deliveryHint"] === "string" ? candidate["deliveryHint"] : null,
          ownerRoot: typeof candidate["ownerRoot"] === "string" ? candidate["ownerRoot"] : null,
        }];
      }),
      projectionEntries: projectionEntries.value.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const candidate = entry as Record<string, unknown>;
        if (typeof candidate["absolutePath"] !== "string" || candidate["absolutePath"].trim() === "") return [];
        return [{
          absolutePath: candidate["absolutePath"].trim(),
          effectiveId: typeof candidate["effectiveId"] === "string" ? candidate["effectiveId"] : null,
          category: typeof candidate["category"] === "string" ? candidate["category"] : null,
          sourcePath: typeof candidate["sourcePath"] === "string" ? candidate["sourcePath"] : null,
          resourceType: typeof candidate["resourceType"] === "string" ? candidate["resourceType"] : null,
        }];
      }),
    };
  } catch (err) {
    return {
      status: "probe_error",
      evidence: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Restore's own decisions, for the check and the plan: the functions RestoreOrchestrator calls. */
export function restoreParityDeps(rigRepo: Parameters<typeof startupToValidateForSeat>[0]["rigRepo"], runtimeAdapters: Record<string, RuntimeAdapter | undefined>, specReader: SeatStartupSpecReader | null, startupRecords: SeatStartupRecords, rigNames: StartupRigNames, continuityStates: ContinuityStates, exists: (path: string) => boolean): RestoreParityDeps {
  return {
    startupToValidate: (rigId, logicalId, listed, selectedCopy) => startupToValidateForSeat({ startupRecords, rigNames, rigRepo, specReader }, { rigId, logicalId, adapters: runtimeAdapters, ...listed, selectedCopy }),
    predictSeatStops: (rigId, snapshotData, listed) => predictSeatStops({ continuityStates, rigNames, startupRecords, rigRepo }, { rigId, data: snapshotData, ...listed }),
    seatGateInputs: (rigId, snapshotData) => liveSeatGateInputs({ continuityStates, rigNames, rigRepo }, { rigId, fallbackRigName: snapshotData.rig.name }),
    predictListedSeatRefusals: (rigId, snapshotData, listed) => predictListedSeatRefusals(
      { startupRecords, rigNames, rigRepo, specReader, runtimeAdapters },
      { rigId, ...listed, snapshot: snapshotData, exists },
    ),
    listedRefusalRemedy: (rigId, logicalId, snapshotData, listed) => listedRefusalRemedy(
      { continuityStates, startupRecords, rigNames, rigRepo, runtimeAdapters },
      { rigId, logicalId, snapshot: snapshotData, ...listed, exists },
    ),
  };
}

/**
 * OF-47: restore's own occupant rule, asked of the current state. With no usable snapshot, `rig up --existing` captures an
 * auto-rehydrate snapshot and restore resolves each seat's occupant from it (deriveRehydrateOccupantsByNode, the capture's
 * own derivation); a seat with several running rows is then failed as an active-occupant ambiguity. The eligibility
 * assessment alone says nothing about that, so the check would call it actionable. Same functions, same wording.
 */
export function withOccupantStops(records: Pick<SessionRecords, "sessionsOfRig" | "deliberatelyStoppedIdsOfRig">, events: Pick<RigEventLog, "freshLaunchEvents">, rig: RigWithRelations, eligibility: { ok: boolean; blockers: string[] }, occupants: Pick<SessionRecords, "currentGenerationsOfRig">): { ok: boolean; blockers: string[]; occupantStops: string[] } {
  const sessions = records.sessionsOfRig(rig.rig.id);
  const states = deriveRehydrateOccupantsByNode(markDeliberateStops(sessions, records.deliberatelyStoppedIdsOfRig(rig.rig.id)), rig.nodes.map((n) => n.id), readFreshOccupantRelations(occupants, events, rig.rig.id));
  const occupantStops: string[] = [];
  for (const node of rig.nodes) {
    const state = states[node.id];
    if (state?.kind === "ambiguous") occupantStops.push(`Restore would not start ${node.logicalId} (failed): ${activeOccupantAmbiguityError(state.candidateIds)}`);
  }
  return { ...eligibility, occupantStops };
}
