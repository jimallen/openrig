import type { Clock } from "./time-values.js";
import { boundHealthEvidence, deriveHealthSourceFreshness, type HealthEvidenceReference, type HealthDetectorObservation, type HealthObservationSource } from "./health/ports.js";
import type { ArchivedRigFacts } from "./archived-rig-facts.js";
import { attachAgentActivity, type SeatInventory } from "./node-inventory.js";
import type { NodeInventoryEntry, SeatLook } from "./node-inventory-types.js";
import { identityVerdictConfirmsSessionMissing } from "./seat/ports.js";

const FRESH_SECONDS = 3_600;
const RETENTION_SECONDS = 30 * 86_400;

/** A seat is lost when its latest session is not at rest and its terminal is confirmed missing. `running` is a crash the daemon has just seen; `detached` is
 *  the same seat after the boot reconcile found its terminal absent and detached the row. `exited` is a supported stop (`rig down`, `rig seat stop`: it writes
 *  the row `exited` with its intent) or an exit someone else recorded, and neither is reported here; a held seat is one a restore left down on purpose. Neither is lost. This is the condition under which `rig ps` prints its advice. */
function isLost(entry: NodeInventoryEntry): boolean {
  const status = entry.storedSessionStatus;
  return (status === "running" || status === "detached")
    && !entry.heldReason
    && identityVerdictConfirmsSessionMissing(entry.identityVerdict);
}

/** The seats of every rig that is not archived: an archived rig is put away on purpose, whatever its sessions say, and none of its seats is built. No look is taken at
 *  a seat, so an entry has neither the size of the conversation nor the persona release: the watchers read this every few seconds on the main thread. */
export function inventoryOfLiveRigs(archive: ArchivedRigFacts, inventory: SeatInventory): Omit<NodeInventoryEntry, SeatLook>[] {
  return liveSeats(archive, inventory, []);
}

/** `inventoryOfLiveRigs` with one look taken at every seat, for the reader that reports what it finds. */
export function inventoryOfLiveRigsLookingAt<L extends SeatLook>(look: L, archive: ArchivedRigFacts, inventory: SeatInventory): Looked<L>[] {
  return liveSeats(archive, inventory, [look]).filter((entry): entry is Looked<L> => entry[look] !== undefined);
}

type Looked<L extends SeatLook> = NodeInventoryEntry & Required<Pick<NodeInventoryEntry, L>>;

function liveSeats(archive: ArchivedRigFacts, inventory: SeatInventory, looks: readonly SeatLook[]): NodeInventoryEntry[] {
  return [...inventory.ofAllRigs({ without: archive.archivedRigIds(), looks }).values()].flat();
}

/** What the activity enrichment of `rig ps` reads: the activity store, the cached structural and motion observations, the terminal status of a Pi seat. */
type ActivityEnrichment = Pick<Parameters<typeof attachAgentActivity>[1], "tmuxAdapter" | "host" | "activityStore" | "structuralActivity" | "seatActivity" | "seatTerminalStatus" | "codexOpenCalls">;

/**
 * workspaces-ja6y (verify-qa2 F2): the seats of every live rig WITH what each is doing now, through the one enrichment `rig ps` uses
 * (attachAgentActivity: hook activity, pane motion, background jobs, a waiting question), capture-free like its default path. `inventoryOfLiveRigs`
 * alone carries no `agentActivity`, so a caller that judges whether a seat is working now must come through here.
 */
export function inventoryOfLiveRigsWithActivity(archive: ArchivedRigFacts, inventory: SeatInventory, enrichment: ActivityEnrichment, clock: Clock): Promise<NodeInventoryEntry[]> {
  return attachAgentActivity(inventoryOfLiveRigs(archive, inventory), { ...enrichment, captureFallback: false, clock });
}

export interface SeatLostHealthDeps {
  /** Every seat of every live rig, as `rig ps` reads them (the node inventory). */
  inventory(): readonly NodeInventoryEntry[];
  /** The messages the pump holds for a seat's session, or null when none. */
  waiting(seatSession: string): { open: number; headId: string | null } | null;
  clock: Clock;
}

/**
 * OF-200: a seat's agent is its terminal's own program, so an agent that crashes ends its terminal and the seat reads lost. Where a login shell stayed
 * above the agent there was a pane to look at; now `rig ps` shows `det` and nothing else did. This source makes it a finding: a session still recorded
 * `running` whose terminal the identity reconciler confirmed missing. A supported stop (`rig down`, `rig seat stop`) writes the session `exited`, so
 * it is never read as lost. Read-only: it restarts nothing, because nothing may restart a seat that a person did not ask to.
 *
 * The episode starts when this process first saw the seat lost: the reconciler rewrites its verdict's time on every poll, so that time cannot anchor
 * an id. A daemon restart starts the episode again.
 */
export class SeatLostHealthSource implements HealthObservationSource {
  private readonly deps: SeatLostHealthDeps;
  readonly name = "seat-lost";
  readonly detectors: string[] = ["seat.lost"];
  private readonly firstSeen: Map<string, string> = new Map();

  constructor(deps: SeatLostHealthDeps) {
    this.deps = deps;
  }

  read(): readonly HealthDetectorObservation[] {
    const evaluatedAt = this.deps.clock.now();
    const lost = this.deps.inventory().filter(isLost);
    const current: Set<string> = new Set();
    const observations: HealthDetectorObservation[] = [];
    for (const entry of lost) {
      const verdict = entry.identityVerdict;
      if (!verdict) throw new Error(`lost seat ${entry.nodeId} missing identityVerdict`);
      const sessionName = entry.canonicalSessionName ?? verdict.sessionName ?? entry.logicalId;
      const key = `${entry.nodeId}|${sessionName}`;
      current.add(key);
      const started = this.firstSeen.get(key) ?? (Date.parse(verdict.observedAt) <= Date.parse(evaluatedAt) ? verdict.observedAt : evaluatedAt);
      this.firstSeen.set(key, started);
      const evidence: HealthEvidenceReference = {
        type: "topology-activity", sourceOrder: 0, observedAt: verdict.observedAt,
        nodeId: entry.nodeId, sessionName, activity: "session_missing", activitySequence: null,
      };
      const windowStart = new Date(Math.min(Date.parse(evaluatedAt) - RETENTION_SECONDS * 1000, Date.parse(verdict.observedAt))).toISOString();
      observations.push({
        kind: "seat-lost",
        scope: { type: "seat", rigId: entry.rigId, seatId: entry.nodeId },
        episodeStartedAt: started,
        lastObservedAt: verdict.observedAt,
        rigId: entry.rigId, rigName: entry.rigName, logicalId: entry.logicalId, sessionName,
        waiting: this.deps.waiting(sessionName),
        source: boundHealthEvidence([evidence], { source: "topology-activity", startedAt: windowStart, endedAt: evaluatedAt, limit: 1, retentionSeconds: RETENTION_SECONDS },
          deriveHealthSourceFreshness({ evaluatedAt, newestSourceAt: verdict.observedAt, maxAgeSeconds: FRESH_SECONDS, available: true })),
      });
    }
    // A seat that came back (or was stopped on purpose) ends its episode: the next time it is lost is a new one.
    for (const key of [...this.firstSeen.keys()]) if (!current.has(key)) this.firstSeen.delete(key);
    return observations;
  }
}
