import type { RigEventLog } from "./rig-event-log.js";
import type { RigRepository } from "./rig-repository.js";
import { rigAdviceHandle, seatRefRigs } from "./rig-ref.js";
import { deriveCanonicalFromEntry, type SeatInventory } from "./node-inventory.js";
import { parseSessionName } from "./session-name.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import type { SeatIdentityVerdict } from "./seat/ports.js";
import type { NativePermissionStore, StoredNativePermissionSelection, ResolvedSeatPermission } from "./native-permission-store.js";
import type { AppliedLaunchObservationReads, StoredAppliedLaunchObservation } from "./applied-launch-observation-reads.js";
import {
  inspectLiveSeatPersonaSkills,
  mergeSeatSkillDrift,
  readSeatSkillDrift,
  seatSkillDriftFix,
  type LiveSeatPersonaSkillsDeps,
  type SeatSkillDriftStatus,
} from "./seat-skill-drift.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";

const SEAT_LOOKUP_GUIDANCE = "List seats with: rig ps --nodes";

export interface SeatStatus {
  seat_ref: string;
  rig_id: RigId;
  rig_name: string;
  /** OF-135: the rig as advice names it in `rig up <rig> --existing` and `<seat>@<rig>`: its name while that reaches it
   *  alone, else its id (rigAdviceHandle). */
  rig_handle: string;
  logical_id: LogicalId;
  pod_id: string | null;
  pod_namespace: string | null;
  runtime: string | null;
  current_occupant: string | null;
  session_status: string | null;
  session_reason: SeatIdentityVerdict["reason"];
  startup_status: NodeInventoryEntry["startupStatus"];
  occupant_lifecycle: NodeInventoryEntry["occupantLifecycle"];
  continuity_outcome: NodeInventoryEntry["continuityOutcome"];
  handover_result: NodeInventoryEntry["handoverResult"];
  previous_occupant: string | null;
  handover_at: string | null;
  restore_outcome: NodeInventoryEntry["restoreOutcome"];
  /** workspaces-o9o.30: the seat's skills differ from its spec's, as its newest launch that replayed saved startup files
   *  found them; null when no drift is known (none found, or a later launch found its skills in line). `state`
   *  "unchecked" (workspaces-l6nmh): that launch could not read its spec to compare against, so its skills are unknown. */
  skills_drift: SeatSkillDriftStatus | null;
  permissions: {
    selectionState: "explicit" | "inherit" | "unknown";
    desired: StoredNativePermissionSelection | null;
    lastLaunchArguments: (Omit<StoredAppliedLaunchObservation, "observedAt"> & { observedAt: string }) | null;
    nativeEffect: "unverified";
    error?: string;
    effective?: ResolvedSeatPermission;
  };
}

export type SeatStatusResult =
  | { ok: true; status: SeatStatus }
  | { ok: false; code: "seat_ref_required" | "seat_not_found"; message: string; guidance: string }
  | { ok: false; code: "seat_ambiguous"; message: string; guidance: string; matches: { rig_name: string; logical_id: LogicalId; current_occupant: string | null }[] };

interface SeatMatch {
  entry: NodeInventoryEntry;
}

export class SeatStatusService {
  private rigRepo: RigRepository;
  private readonly inventory: SeatInventory;
  private eventLog: RigEventLog;
  /** The seat's native permission decisions (workspaces-pocg.15.4): handed in, never built from a database handle in the domain. */
  private readonly nativePermissions: NativePermissionStore;
  /** The last launch's applied arguments (workspaces-yn3o.1): handed in, never built from the rig repository's handle in the domain. */
  private readonly launchObservations: AppliedLaunchObservationReads;
  /** workspaces-9a3bx: live non-catalog persona skill inspection against the seat's runtime skills folder. */
  private readonly livePersonaSkills: LiveSeatPersonaSkillsDeps | undefined;

  constructor(deps: {
    rigRepo: RigRepository;
    eventLog: RigEventLog;
    inventory: SeatInventory;
    nativePermissions: NativePermissionStore;
    launchObservations: AppliedLaunchObservationReads;
    livePersonaSkills?: LiveSeatPersonaSkillsDeps | undefined;
  }) {
    this.rigRepo = deps.rigRepo;
    this.nativePermissions = deps.nativePermissions;
    this.launchObservations = deps.launchObservations;
    this.inventory = deps.inventory;
    this.eventLog = deps.eventLog;
    this.livePersonaSkills = deps.livePersonaSkills;
  }

  getStatus(seatRef: string): SeatStatusResult {
    const ref = seatRef.trim();
    if (!ref) {
      return { ok: false, code: "seat_ref_required", message: "seat reference is required", guidance: SEAT_LOOKUP_GUIDANCE };
    }

    let matches = this.findMatches(ref);
    // Same-name rig history (per-dir relaunches) must not make every seat verb
    // refuse forever: if exactly one match belongs to a currently-running rig,
    // that is the answer. Differently named rigs stay ambiguous.
    // SeatLifecycleService.resolveSeat mirrors this rule.
    if (new Set(matches.map((m) => m.entry.rigName)).size === 1) {
      const running = matches.filter((m) => m.entry.sessionStatus === "running");
      if (running.length === 1) matches = running;
    }
    const [match] = matches;
    if (!match) {
      return { ok: false, code: "seat_not_found", message: `Seat "${ref}" not found`, guidance: SEAT_LOOKUP_GUIDANCE };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "seat_ambiguous",
        message: `Seat "${ref}" matched multiple nodes`,
        guidance: SEAT_LOOKUP_GUIDANCE,
        matches: matches.map(({ entry }) => ({
          rig_name: entry.rigName,
          logical_id: entry.logicalId,
          current_occupant: entry.canonicalSessionName,
        })),
      };
    }

    return { ok: true, status: this.projectStatus(ref, match.entry) };
  }

  private findMatches(ref: string): SeatMatch[] {
    // OPR.0.4.6.MH1 FR-8: the shared parse contract (greedy first-@ rig).
    const parsed = parseSessionName(ref);
    if (parsed.kind === "canonical") {
      const localRef = parsed.member;
      // OF-135: the rig part is a rig id first, then a name (as `rig down` resolves a rig, cli/src/rig-handle.ts). Session
      // names carry the rig's NAME, so an id ref is matched as `<member>@<that rig's name>` (for a name ref, the ref itself).
      const rigs = seatRefRigs(this.rigRepo, parsed.rig);
      return rigs.flatMap((rig) => {
        const asNamed = `${localRef}@${rig.name}`;
        return this.entriesForRig(rig.id).filter((entry) =>
          entry.canonicalSessionName === asNamed
          || deriveCanonicalFromEntry(entry) === asNamed
          || entry.logicalId === localRef
        ).map((entry) => ({ entry }));
      });
    }

    return this.rigRepo.listRigs().flatMap((rig) =>
      this.entriesForRig(rig.id).filter((entry) =>
        entry.canonicalSessionName === ref || entry.logicalId === ref
      ).map((entry) => ({ entry }))
    );
  }

  private entriesForRig(rigId: RigId): NodeInventoryEntry[] {
    return this.inventory.ofRig(rigId);
  }

  private projectStatus(seatRef: string, entry: NodeInventoryEntry): SeatStatus {
    const rigHandle = rigAdviceHandle(this.rigRepo, entry.rigId, entry.rigName);
    const recordedDrift = readSeatSkillDrift(this.eventLog, entry.nodeId);
    const liveDrift = this.livePersonaSkills
      ? inspectLiveSeatPersonaSkills(
        { rigId: entry.rigId, nodeId: entry.nodeId, runtime: entry.runtime, cwd: entry.cwd },
        this.livePersonaSkills,
      )
      : { kind: "not_applicable" as const };
    return {
      seat_ref: seatRef,
      rig_id: entry.rigId,
      rig_name: entry.rigName,
      rig_handle: rigHandle,
      logical_id: entry.logicalId,
      pod_id: entry.podId,
      pod_namespace: entry.podNamespace ?? null,
      runtime: entry.runtime,
      current_occupant: entry.canonicalSessionName,
      session_status: entry.sessionStatus,
      session_reason: entry.identityVerdict?.reason ?? null,
      startup_status: entry.startupStatus,
      occupant_lifecycle: entry.occupantLifecycle,
      continuity_outcome: entry.continuityOutcome,
      handover_result: entry.handoverResult,
      previous_occupant: entry.previousOccupant,
      handover_at: entry.handoverAt,
      restore_outcome: entry.restoreOutcome,
      skills_drift: mergeSeatSkillDrift(recordedDrift, liveDrift, seatSkillDriftFix(entry.logicalId, rigHandle)),
      permissions: this.permissionStatus(entry.nodeId, entry.runtime),
    };
  }

  private permissionStatus(nodeId: NodeId, runtime?: string | null): SeatStatus["permissions"] {
    const observation = this.launchObservations.readCurrent(nodeId);
    const lastLaunchArguments = observation ? { ...observation, observedAt: "text" in observation.observedAt
      ? observation.observedAt.text : observation.observedAt.nonText as string } : null;
    try {
      const store = this.nativePermissions;
      const desired = store.read(nodeId);
      const effective = runtime ? store.resolve(nodeId, runtime) : undefined;
      return { selectionState: desired ? "explicit" : "inherit", desired, lastLaunchArguments, nativeEffect: "unverified", ...(effective ? { effective } : {}) };
    } catch (error) {
      return { selectionState: "unknown", desired: null, lastLaunchArguments, nativeEffect: "unverified", error: (error as Error).message };
    }
  }
}
