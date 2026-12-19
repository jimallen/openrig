import { matchesSnapshotOccupants, assessRehydrateState } from "../domain/rehydrate-eligibility.js";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { nodeCwdFs } from "./node-cwd-fs.js";
import { dirname, resolve } from "node:path";
import type { StartupReadPorts } from "../domain/seat-startup-records.js";
import type { RigEventLog } from "../domain/rig-event-log.js";
import type { QueueItems } from "../domain/queue-items.js";
import type { NativeProcessLister } from "../domain/native-process-lineage.js";
import type { SeatInventory } from "../domain/node-inventory.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SnapshotRepository } from "../domain/snapshot-repository.js";
import { isUnreadableSnapshot } from "../domain/snapshot-repository.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { RuntimeAdapter } from "../domain/runtime-adapter.js";
import type { SeatStartupSpecReader } from "../domain/seat-startup-source.js";
import { RestoreCheckService, type RestoreCheckDeps } from "../domain/restore-check-service.js";
import { probeStoredStartupContext, restoreParityDeps, withOccupantStops } from "../domain/restore/restore-check-context.js";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "../domain/session-records.js";
import { findSessionOwnerOtherThan } from "../domain/session-ownership.js";
import { savedRowDamage } from "../domain/node-row-damage.js";
import { classifyRunningSessions } from "../domain/restore/restore-running-sessions.js";
import { relayEventNames } from "../domain/provider/claude/claude-activity-hooks.js";
import { classifySessionLiveness, SESSION_LIVENESS_DEADLINE_MS } from "../domain/session-liveness.js";
import type { TmuxAdapter } from "./tmux.js";
import { createNodeHostEnvironment } from "./node-host-environment.js";
import { OPENRIG_HOME } from "../openrig-compat.js";

/** Per-probe deadline shared with the restore orchestrator. */
export const RESTORE_CHECK_PROBE_TIMEOUT_MS: typeof SESSION_LIVENESS_DEADLINE_MS = SESSION_LIVENESS_DEADLINE_MS;

/**
 * OPR.0.4.3.22 — build a RestoreCheckService wired to the live daemon
 * repositories. Extracted so the rig-status compose route can consume the SAME
 * restore-check readiness signal (RecoveryPlan) the `/api/restore-check` route
 * emits, rather than re-implementing it (ponytail: one restore-check, composed).
 */
export function createRestoreCheckService(
  rigRepo: RigRepository,
  occupantRecords: SessionRecords,
  inventory: SeatInventory,
  snapshotRepo: SnapshotRepository,
  eventLog: RigEventLog,
  tmuxAdapter?: TmuxAdapter,
  opts?: {
    probeTimeoutMs?: number;
    /** Queue aggregate reader; missing means the store cannot be inspected. */
    queueItems?: Pick<QueueItems, "assertStoreQueryable"> | undefined;
    /** The runtime adapters restore is given (the app's `runtimeAdapters`) and the seam it re-reads a seat's spec
     *  through (`podInstantiator`). With them the check asks restore's own decisions (restoreParity) what restore would
     *  validate and refuse; without them it judges a seat's saved context from `getStartupContext` alone. */
    runtimeAdapters?: Record<string, RuntimeAdapter | undefined>;
    specReader?: SeatStartupSpecReader | null;
    startupStore?: StartupReadPorts;
    continuityStates?: import("../domain/continuity-states.js").ContinuityStates;
    /** The process lister the liveness probe reads an agent seat's program through (the app's `listProcesses`); none handed: the table is unavailable. */
    listProcesses?: NativeProcessLister;
    /** The Session aggregate's port (the app's `sessionRecords`), asked who else owns a live session's name; none handed: the question throws. */
    sessionRecords?: SessionRecords;
  },
): RestoreCheckService {
  if (!opts?.startupStore) throw new Error("restore-check: startup bundle is required for restore parity and rehydrate");
  if (!opts.continuityStates) throw new Error("restore-check: continuity states are required for restore parity");
  const rehydrate = opts.startupStore.rehydrateSnapshotFacts;
  const startupRecords = opts.startupStore.startupRecords;
  const probeTimeoutMs = opts.probeTimeoutMs ?? RESTORE_CHECK_PROBE_TIMEOUT_MS;
  // This host: the OpenRig home and the state paths the check judges; the terminal kind is the adapter's, tmux when none is handed.
  const host = createNodeHostEnvironment(() => tmuxAdapter?.hostKind ?? "tmux");
  const serviceDeps: RestoreCheckDeps = {
    host,
    env: process.env,
    // The SAME classification the restore orchestrator's liveness gate uses
    // (classifySessionLiveness over hasSession): a missing tmux server counts
    // as dead, exactly as `rig up --existing` reads it. A probe that throws or
    // outlives the deadline is "unreadable" (liveness unknown), never guessed.
    probeSeatLiveness: tmuxAdapter
      ? (sessionName: string) => classifySessionLiveness(tmuxAdapter, host, sessionName, probeTimeoutMs, { runtimeOfSession: (name: string) => (opts.sessionRecords ?? UNAVAILABLE_SESSION_RECORDS).runtimeOfSessionName(name), ...(opts.listProcesses ? { listProcesses: opts.listProcesses } : {}) })
      : undefined,
    stateDir: OPENRIG_HOME,
    substrateRoot: dirname(host.sharedDocsRigsRoot()),
    probeQueueStore: () => {
      try {
        // The durable queue is the daemon's SQLite table. Empty is a valid
        // state; restore-check only proves the store can be queried.
        if (!opts.queueItems) return { available: false, evidence: "Daemon SQLite queue store could not be inspected: queue reader unavailable" };
        opts.queueItems.assertStoreQueryable();
        return { available: true, evidence: "Daemon SQLite queue_items store is queryable; an empty queue is valid" };
      } catch (err) {
        return {
          available: false,
          evidence: `Daemon SQLite queue_items store could not be queried: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    getClaudeActivityHookEvents: () => relayEventNames(
      { exists: existsSync, readFile: (path) => readFileSync(path, "utf-8") },
      resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/claude.json"),
    ),
    rigRefs: rigRepo, // OF-152: ids across every rig (archived included), names among unarchived ones
    listRigs: () => {
      const rigs = rigRepo.listRigs();
      return rigs.map((r) => ({ rigId: r.id, name: r.name }));
    },
    seatsOfRig: (rigId: RigId) => inventory.ofRig(rigId),
    getStartupContext: (nodeId: NodeId) => {
      return probeStoredStartupContext(startupRecords, nodeId);
    },
    // OF-32: a seat started fresh re-reads this recorded spec; the advice and the restore prediction say so.
    getRigSpecSource: (rigId: RigId) => rigRepo.getRigSpecSource(rigId),
    // OF-62: the same predicate restore's pre-restore snapshot refuses on.
    getSavedRowDamage: (rigId: RigId) => (rigRepo.getRig(rigId)?.nodes ?? []).flatMap((node) => {
      const damage = savedRowDamage(node);
      return damage.length > 0 ? [{ logicalId: node.logicalId, damage }] : [];
    }),
    hasSnapshot: (rigId: RigId) => {
      return snapshotRepo.listSnapshots(rigId).some((snapshot) => !isUnreadableSnapshot(snapshot));
    },
    countDamagedSnapshots: (rigId: RigId) => snapshotRepo.listSnapshots(rigId).filter((snapshot) => isUnreadableSnapshot(snapshot)).length,
    getLatestSnapshot: (rigId: RigId) => {
      const snapshot = snapshotRepo.getLatestSnapshot(rigId);
      return snapshot ? { id: snapshot.id, kind: snapshot.kind } : null;
    },
    getRestoreInputs: (rigId: RigId) => {
      const rig = rigRepo.getRig(rigId);
      if (!rig) return { unavailable: `Rig ${rigId} no longer exists` };
      const selected = snapshotRepo.selectRestoreUsable(rigId);
      if (!selected.ok || !matchesSnapshotOccupants(rehydrate, eventLog, rig, selected.snapshot, occupantRecords)) {
        return {
          currentStateRehydrate: withOccupantStops(opts.sessionRecords ?? UNAVAILABLE_SESSION_RECORDS, eventLog, rig, assessRehydrateState(rehydrate, eventLog, rig, occupantRecords), occupantRecords),
          reason: selected.ok ? "Selected snapshot names an older occupant" : selected.message,
        };
      }
      return { snapshot: selected.snapshot, servicesRecord: rigRepo.getServicesRecord(rigId) };
    },
    probeDaemonHealth: () => {
      // We're inside the daemon — if this route is responding, daemon is healthy
      return { healthy: true, evidence: "Daemon running (responding to API requests)" };
    },
    exists: (path: string) => {
      try { return existsSync(path); } catch { return false; }
    },
    cwdFs: nodeCwdFs,
    isWritable: (path: string) => {
      try { accessSync(path, constants.W_OK); return true; } catch { return false; }
    },
    readFile: (path: string) => readFileSync(path, "utf-8"),
    classifyRunningSessions: tmuxAdapter
      ? async (rigId, probe) => {
        const sessions = (opts.sessionRecords ?? UNAVAILABLE_SESSION_RECORDS).sessionsOfRig(rigId);
        const classification = await classifyRunningSessions(sessions, probe);
        // OF-47: the advice names the sessions restore refuses on, so it carries their tmux names (restore needs only ids).
        const refusing = new Set([...classification.live, ...classification.unknown]);
        const refusingRows = sessions.filter((s) => refusing.has(s.id));
        const sessionNames = Object.fromEntries(refusingRows.map((s) => [s.id, s.sessionName]));
        // The probe is global by tmux name: a live name may belong to ANOTHER seat or rig. Teardown asks the same question
        // (SessionRecords.ownerOtherThan, archived rigs ignored) before it kills; the advice must too.
        const owners = refusingRows.flatMap((s) => {
          const owner = findSessionOwnerOtherThan(opts.sessionRecords ?? UNAVAILABLE_SESSION_RECORDS, s.sessionName, s.nodeId, { countReleased: true, ignoreArchived: true });
          return owner ? [[s.id, owner] as const] : [];
        });
        const sessionOwners = Object.fromEntries(owners.map(([id, owner]) => [id, `${owner.logicalId}@${owner.rigName}`]));
        // Rig names are not unique: the advice decides "a seat of this same rig" on the owner's rig id.
        const sessionOwnerRigIds = Object.fromEntries(owners.map(([id, owner]) => [id, owner.rigId]));
        return { ...classification, sessionNames, sessionOwners, sessionOwnerRigIds };
      }
      : undefined,
    restoreParity: opts.runtimeAdapters ? restoreParityDeps(rigRepo, opts.runtimeAdapters, opts.specReader ?? null, opts.startupStore.startupRecords, opts.startupStore.rigNames, opts.continuityStates, existsSync) : undefined,
  };
  return new RestoreCheckService(serviceDeps);
}
