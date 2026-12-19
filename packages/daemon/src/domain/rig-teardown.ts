import { captureSkippingUnreadable } from "./snapshot-capture.js";
import { broadcastOver, deleteRigRecord, rigRecordTransitionsOver } from "./rig-record-lifecycle.js";
import type { RigRecords } from "./rig-records.js";
import type { RigRepository } from "./rig-repository.js";
import type { SnapshotCapture } from "./snapshot-capture.js";
import type { EventBus } from "./event-bus.js";
import { RigNotFoundError } from "./errors.js";
import type { ResumeMetadataRefresher } from "./resume-metadata-refresher.js";
import nodePath from "node:path";
import { removeManagedBlocksFromFile, DEFAULT_CLAUDE_MANAGED_BLOCK_FILE } from "./managed-blocks.js";
import { stripSeatHomeManagedBlocks, type SeatHomeAgentsFsOps } from "./seat-home-agents.js";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "./session-records.js";
import { findSessionOwnerOtherThan } from "./session-ownership.js";
import type { SimulatorLifecycle } from "./simulator-lifecycle.js";
import type { RigId } from "./rig-id.js";
import type { SeatDelivery, SessionLifecycle, TerminalServerState } from "./seat-terminal.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { SeatWriteOutcome } from "./seat/ports.js";


export interface StoppedSeatCommit {
  readonly sessionId: string;
  readonly nodeId: NodeId;
}

export interface AlreadyStoppedSeatCommit {
  readonly rigId: RigId;
  readonly sessionId: string;
  readonly nodeId: NodeId;
  readonly expectedBinding: ReturnType<SessionRecords["bindingOf"]>;
}

export interface RigTeardownStorage {
  isRigArchived(rigId: RigId): boolean;
  // workspaces-3lrr: every session-row write below goes through the seat writer (SeatWriter, keyed by the row's seat), built by the adapter
  // over the `sessions` the orchestrator holds, so the rows are written exactly where and as they were. Teardown writes no row itself.
  /** Atomically mark the killed session intentionally stopped and clear its node binding. */
  commitStoppedSeat(input: StoppedSeatCommit, sessions: SessionRecords): SeatWriteOutcome;
  /** Atomically mark an already-ended session intentionally stopped and clear its binding if neither changed during probe. */
  commitAlreadyStoppedSeatIfUnchanged(input: AlreadyStoppedSeatCommit, sessions: SessionRecords): boolean;
  /** End an adopted (origin=claimed) session row (current or older) as detached without killing its live terminal. */
  detachAdoptedSession(sessionId: string, sessions: SessionRecords): SeatWriteOutcome;
  /** SEAT-INV-4: end one row of a seat on purpose (an older row, or a duplicate whose name the kept row's kill ends), no binding change. */
  stopSessionRow(sessionId: string, sessions: SessionRecords): SeatWriteOutcome;
  /** OF-68 F8 narrow compensation: put back a duplicate row ended early when the kill of its same tmux session name failed. */
  restoreDuplicateAfterFailedKill(sessionId: string, status: string, sessions: SessionRecords): SeatWriteOutcome;
  unstoppedLatestEndedSessionsOfRig(rigId: RigId): { id: string; nodeId: NodeId; sessionName: SessionName }[];
  otherActiveRigNodeCwds(rigId: RigId): { rigId: RigId; runtime: string | null; cwd: string; sessionName: SessionName | null }[];
  distinctNodeCwdsOfRig(rigId: RigId): { runtime: string | null; cwd: string | null; sessionName: SessionName | null }[];
}

export interface RigTeardownFiles {
  exists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  deleteFile(path: string): void;
  fileIdentity(resolvedPath: string): { realPath: string; dev: number; ino: number } | null;
}

/** What this file needs of a seat's terminal: SeatDelivery, SessionLifecycle (domain/seat-terminal.ts). */
type SeatTerminal = SeatDelivery & SessionLifecycle;

export interface TeardownResult {
  rigId: RigId;
  sessionsKilled: number;
  snapshotId: string | null;
  deleted: boolean;
  deleteBlocked: boolean;
  alreadyStopped: boolean;
  errors: string[];
  /** OF-36 Q1 (Jim, "Skip that seat, warn"): what the teardown did that is worth knowing but is not a failure, such as
   *  a seat whose saved startup context was not copied into the snapshot. `rig down` prints them and still exits 0. */
  warnings?: string[];
}

interface TeardownOptions {
  delete?: boolean;
  /** Reserved for future graceful-stop support. Currently a no-op because
   *  tmux kill-session is already immediate — there is no graceful stop to skip. */
  force?: boolean;
  snapshot?: boolean;
}

interface TeardownDeps {
  storage: RigTeardownStorage;
  files: RigTeardownFiles;
  rigRepo: RigRepository;
  /** The Session aggregate's port (U12c): who else owns a tmux session name. Absent means unavailable: the first ownership question throws. */
  sessionRecords?: SessionRecords | undefined;
  tmuxAdapter: SeatTerminal;
  snapshotCapture: SnapshotCapture;
  eventBus: EventBus;
  /** The rig record's atomic writes (the delete commit); checked at the SQLite composition edge. */
  rigRecords: RigRecords;
  resumeMetadataRefresher?: ResumeMetadataRefresher;
  /** Outbound port to stop transcript capture for a killed session (workspaces-h0tmy, F221). */
  stopTranscriptRotation?: ((sessionName: string) => void) | undefined;
  serviceOrchestrator?: import("./service-orchestrator.js").ServiceOrchestrator;
  /** OF-208: erases a deleted rig's attributed, shut-down simulators after the delete committed. */
  simulatorLifecycle?: SimulatorLifecycle | undefined;
  /** #64: resolves a Codex or Pi seat's isolated `<seat_home>/AGENTS.md` path for managed-block cleanup. */
  seatHomeAgentsPath?: (runtime: string, sessionName: SessionName) => string | null;
  /** #64 / U6: symlink-safe atomic file operations port for seat_home cleanup (wired at startup.ts). */
  seatHomeFs?: SeatHomeAgentsFsOps;
  /** workspaces-kjrp: the host platform, which decides whether guidance paths without a file identity compare case-folded
   *  (win32). Required: the composition root hands in the running process's platform; the domain reads no process global. */
  platform: string;
}

interface LatestNodeSession {
  nodeId: NodeId;
  sessionId: string;
  sessionName: SessionName;
  status: string;
  runtime: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  cwd: string | null;
  /** An adopted (`claimed`) session is not OpenRig's to kill (OF-155: the latest row's as well as an older one's). */
  origin?: "claimed" | "launched";
}

/** The state one teardown carries from the pre-snapshot duplicate pass into the kill loop. */
interface TeardownRun {
  rigId: RigId;
  archived: boolean;
  /** `rig down --delete`: the rig's rows are deleted afterwards, so advice cannot name a row to release. */
  deleting: boolean;
  result: TeardownResult;
  killFailures: number;
  /** A tmux name is killed at most once per teardown. Rows sharing a name (a seat's older row often carries the
   *  newest row's name) follow the first row's outcome instead of killing, or reporting a failure, a second time. */
  handledNames: Map<string, "ended" | "failed">;
  /** Duplicate rows ended before the snapshot with no kill of their own (their name is a kept row's): put back if that kill fails. */
  rowsEndedEarly: { sessionId: string; sessionName: SessionName; status: string }[];
  /** Per node, the tmux names of its live adopted (`claimed`) rows. */
  claimedNames: ReadonlyMap<string, ReadonlySet<string>>;
  currentLiveGuidanceTargets: () => Set<string>;
}

/**
 * Graceful rig shutdown. Kills tmux sessions, clears bindings, marks
 * sessions exited. Optionally snapshots before teardown, optionally
 * deletes rig record.
 */
export class RigTeardownOrchestrator {
  private readonly sessionRecords: SessionRecords;
  private deps: TeardownDeps;
  private readonly platform: string;

  constructor(deps: TeardownDeps) {
    this.sessionRecords = deps.sessionRecords ?? UNAVAILABLE_SESSION_RECORDS;
    this.deps = deps;
    this.platform = deps.platform;
  }

  /** The persistence storage port backing this teardown orchestrator. */
  get teardownStorage(): RigTeardownStorage {
    return this.deps.storage;
  }

  async teardown(rigId: RigId, opts?: TeardownOptions): Promise<TeardownResult> {
    // 1. Validate rig
    const rig = this.deps.rigRepo.getRig(rigId);
    if (!rig) throw new RigNotFoundError(rigId);

    const guard = this.deps.tmuxAdapter.deliveryGuard;
    const ids = rig.nodes.map(node => node.id);
    if (guard && ids.some(id => !guard.ownsLifecycle(id))) return guard.lifecycle(ids, () => this.teardown(rigId, opts));
    const result: TeardownResult = {
      rigId, sessionsKilled: 0, snapshotId: null,
      deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
    };
    const archived = this.deps.storage.isRigArchived(rigId);
    // A live seat can create its guidance while teardown awaits tmux. Resolve
    // file identities only after those waits, immediately before each cleanup.
    const currentLiveGuidanceTargets = () => this.liveGuidanceTargets(rigId);

    // 2. Get latest session per node
    const liveSessions = this.getLatestLiveSessions(rigId);
    // OF-54: a seat's older rows can still be live when its newest row is not (or is a dead running row).
    const olderLiveSessions = this.sessionRecords.olderLiveSessionsOfRig(rigId);

    // 3. Check if already stopped
    if (liveSessions.length === 0 && olderLiveSessions.length === 0) {
      // Additional intent is best-effort; keep down's existing result if it cannot be recorded.
      const ignoreIntentRecordError = (): void => undefined;
      await this.recordAlreadyStoppedIntent(rigId).catch(ignoreIntentRecordError);
      this.cleanupManagedGuidanceFiles(rigId, currentLiveGuidanceTargets());
      result.alreadyStopped = true;
      // Still tear down services even if no agent sessions are running
      if (this.deps.serviceOrchestrator) {
        try {
          const serviceResult = await this.deps.serviceOrchestrator.teardown(rigId);
          if (!serviceResult.ok) result.errors.push(`Service teardown warning: ${serviceResult.error}`);
          else if (serviceResult.kept) result.errors.push(serviceResult.kept);
        } catch (err) {
          result.errors.push(`Service teardown warning: ${(err as Error).message}`);
        }
      }
      // Skip to delete if requested
      if (opts?.delete) {
        this.atomicDelete(rigId);
        result.deleted = true;
      } else {
        this.deps.eventBus.emit({ type: "rig.stopped", rigId });
      }
      return result;
    }

    // 3b. OF-116 F7 (Jim, 2026-10-27): a seat's older duplicate live rows end BEFORE the auto-pre-down snapshot, so the
    // snapshot records ONE running occupant for the seat instead of an active-occupant ambiguity that `rig up --existing`
    // then fails the seat on. Only a row with a LATER live row on the same seat is a duplicate: an older row that is the
    // seat's only live occupant is still recorded as the occupant.
    const c: TeardownRun = {
      rigId, archived, deleting: opts?.delete === true, result, killFailures: 0,
      handledNames: new Map(), rowsEndedEarly: [],
      claimedNames: this.sessionRecords.claimedLiveSessionNamesOfRig(rigId),
      currentLiveGuidanceTargets,
    };
    const supersededDuplicates = this.sessionRecords.supersededLiveSessionsOfRig(rigId);
    if (supersededDuplicates.length > 0) {
      const duplicateIds = new Set(supersededDuplicates.map(session => session.sessionId));
      const keptNames: Map<string, Set<string>> = new Map();
      for (const kept of [...liveSessions, ...olderLiveSessions]) {
        if (duplicateIds.has(kept.sessionId)) continue;
        let names = keptNames.get(kept.nodeId);
        if (!names) keptNames.set(kept.nodeId, names = new Set());
        names.add(kept.sessionName);
      }
      for (const duplicate of supersededDuplicates) {
        if (duplicate.origin !== "claimed" && keptNames.get(duplicate.nodeId)?.has(duplicate.sessionName)) {
          // The seat's kept row carries this very tmux name, so there is no second session to kill: end the ROW only (the
          // kept row's kill, below, ends the session). A failed kill puts the row back.
          const stopOutcome = this.deps.storage.stopSessionRow(duplicate.sessionId, this.sessionRecords);
          if (stopOutcome.kind === "refused") {
            result.errors.push(`Failed to stop duplicate session '${duplicate.sessionId}' (${duplicate.sessionName}): ${stopOutcome.reason}`);
            c.killFailures++;
          } else {
            c.rowsEndedEarly.push({ sessionId: duplicate.sessionId, sessionName: duplicate.sessionName, status: duplicate.status });
          }
          continue;
        }
        await this.endSession(duplicate, true, c);
      }
    }
    // What is still live and older once the duplicates are ended: the rows the kill loop below acts on.
    const olderRemaining = supersededDuplicates.length > 0 ? this.sessionRecords.olderLiveSessionsOfRig(rigId) : olderLiveSessions;

    // 4. Auto-snapshot before teardown (always, best-effort)
    try {
      if (this.deps.resumeMetadataRefresher) {
        // A live namesake cannot supply resume metadata for an archived row.
        // Keep that row's own token in the snapshot, just as the kill below
        // leaves the other owner's session alone.
        const refreshableSessions = !archived ? liveSessions : liveSessions.filter(
          session => findSessionOwnerOtherThan(this.sessionRecords, session.sessionName, session.nodeId, { countReleased: true, ignoreArchived: true }) === null,
        );
        await this.deps.resumeMetadataRefresher.refresh(refreshableSessions);
      }
    } catch (err) {
      result.errors.push(`Resume metadata refresh failed: ${(err as Error).message}`);
    }
    // Discovery is best-effort; preserve the durable ledger even if it fails.
    try {
      // OF-36 Q1: a seat whose saved startup context is not JSON is captured with no copy, and warned, instead of
      // failing the whole rig's snapshot.
      const { snapshot: snap, warnings } = captureSkippingUnreadable(this.deps.snapshotCapture, rigId, "auto-pre-down");
      result.snapshotId = snap.id;
      if (warnings.length > 0) result.warnings = warnings;
    } catch (err) {
      result.errors.push(`Snapshot failed: ${(err as Error).message}`);
      // Best-effort — teardown proceeds even if snapshot fails
    }

    // 5. Kill each live session
    const olderIds = new Set(olderRemaining.map(session => session.sessionId));
    for (const session of [...liveSessions, ...olderRemaining]) {
      await this.endSession(session, olderIds.has(session.sessionId), c);
    }
    // A name whose kill failed is still live, so a duplicate row that was ended early only to keep the snapshot readable
    // goes back to running: the failure leaves every row of that name live (OF-68 F8).
    for (const early of c.rowsEndedEarly) {
      if (c.handledNames.get(early.sessionName) === "failed") {
        const restoreOutcome = this.deps.storage.restoreDuplicateAfterFailedKill(early.sessionId, early.status, this.sessionRecords);
        if (restoreOutcome.kind === "refused") {
          result.errors.push(`Failed to restore duplicate session '${early.sessionId}' (${early.sessionName}) after failed kill: ${restoreOutcome.reason}`);
          c.killFailures++;
        }
      }
    }
    const killFailures = c.killFailures;
    // Stop live sessions before probing historical rows; bookkeeping must not fail down.
    const ignoreIntentRecordError = (): void => undefined;
    await this.recordAlreadyStoppedIntent(rigId).catch(ignoreIntentRecordError);
    this.cleanupManagedGuidanceFiles(rigId, currentLiveGuidanceTargets());

    // 5b. Tear down services if they exist
    if (this.deps.serviceOrchestrator) {
      try {
        const serviceResult = await this.deps.serviceOrchestrator.teardown(rigId);
        if (!serviceResult.ok) result.errors.push(`Service teardown warning: ${serviceResult.error}`);
        else if (serviceResult.kept) result.errors.push(serviceResult.kept);
      } catch (err) {
        result.errors.push(`Service teardown warning: ${(err as Error).message}`);
        // Best-effort — rig teardown continues
      }
    }

    // 6. Delete if requested (blocked by kill failures)
    if (opts?.delete) {
      if (killFailures > 0) {
        result.errors.push("Rig deletion blocked: some sessions could not be killed");
        result.deleted = false;
        result.deleteBlocked = true;
      } else {
        try {
          this.atomicDelete(rigId);
          result.deleted = true;
        } catch (err) {
          result.errors.push(`Rig deletion failed: ${(err as Error).message}`);
          result.deleted = false;
        }
      }
    } else if (killFailures > 0) {
      // workspaces-ac3z: some sessions are still live, so the rig did not stop; the log says so with the count, never rig.stopped.
      this.deps.eventBus.emit({ type: "rig.stop_partial", rigId, killFailures });
    } else {
      this.deps.eventBus.emit({ type: "rig.stopped", rigId });
    }

    return result;
  }

  /**
   * Ends one live session row of a rig being taken down: kills its tmux session (or leaves it alone when it is not this
   * seat's to kill) and records the outcome on the row. `older`: the row is not its seat's latest, so it never owns the
   * seat's binding. A tmux name is killed at most once per teardown (`c.handledNames`).
   */
  private async endSession(session: LatestNodeSession, older: boolean, c: TeardownRun): Promise<void> {
    const { result, handledNames } = c;
    const handled = handledNames.get(session.sessionName);
    if (handled === "failed") {
      // The first row's kill (or probe) failed and already said so: the session is still live, so this row stays
      // live too, and the rig is not fully down (delete stays blocked).
      c.killFailures++;
      return;
    }
    if (session.origin === "claimed" && handled === undefined) {
      // An adopted session is not OpenRig's to kill (`rig seat stop` refuses it). End the ROW only, with no stop intent
      // (nothing of ours stopped it), and leave its tmux session running. `detached`, not
      // `exited`, so the row still holds the name against another seat's kill. OF-155 (Jim, 2026-10-28): the seat's
      // LATEST adopted session is left running too, as rig seat stop leaves it.
      const detachOutcome = this.deps.storage.detachAdoptedSession(session.sessionId, this.sessionRecords);
      if (detachOutcome.kind === "refused") {
        result.errors.push(`Failed to detach adopted session '${session.sessionId}' (${session.sessionName}): ${detachOutcome.reason}`);
        c.killFailures++;
        return;
      }
      (result.warnings ??= []).push(older
        ? `Session '${session.sessionName}' is an older row of this seat that was adopted (origin=claimed), not launched by OpenRig: its row was ended and its tmux session was left running.`
        : `Session '${session.sessionName}' was adopted (origin=claimed), not launched by OpenRig: rig down ended its row and left its tmux session running, as rig seat stop would. It is yours to stop: end it yourself if it is no longer wanted.${c.deleting ? " The rig is deleted, so nothing of OpenRig's holds it any more." : ""}`);
      return;
    }
    // An archived rig may retain a stale row for a name now owned by a live rig.
    // That name cannot identify the archived rig's tmux session for a kill.
    // An OLDER row's name is only a historical label: any other live owner of that name
    // (OF-54) means the tmux session is not this seat's to kill, whatever the rig's state.
    const ownedByAnotherRig = (older || c.archived) && findSessionOwnerOtherThan(this.sessionRecords, session.sessionName, session.nodeId, { countReleased: true, ignoreArchived: true },
    ) !== null;
    // OF-116 N3: an older launched row that carries the name of an adopted session of the SAME seat is not a second
    // session: the name is the person's. The row ends; the session is left running.
    const adoptedNameOfThisSeat = older && session.origin !== "claimed" && (c.claimedNames.get(session.nodeId)?.has(session.sessionName) ?? false);
    const notOursToKill = ownedByAnotherRig || adoptedNameOfThisSeat;
    let absent = notOursToKill || handled === "ended";
    if (!absent && typeof this.deps.tmuxAdapter.probeSession === "function") {
      try {
        const probe = await this.deps.tmuxAdapter.probeSession(session.sessionName);
        absent = probe.state === "absent";
        if (probe.state !== "present" && !absent) {
          result.errors.push(`Could not confirm session '${session.sessionName}' is absent: ${probe.state === "transport_unavailable" ? probe.cause : probe.state}`);
          c.killFailures++;
          handledNames.set(session.sessionName, "failed");
          return;
        }
      } catch (err) {
        result.errors.push(`Could not check session '${session.sessionName}': ${(err as Error).message}`);
        c.killFailures++;
        handledNames.set(session.sessionName, "failed");
        return;
      }
    }
    const killResult = absent ? { ok: false, code: "session_not_found" } :
      await this.deps.tmuxAdapter.killSession(session.sessionName);

    // workspaces-91qk: a stopped terminal server is the result's typed `server` answer; the message is never read for it.
    const missingSession = (killResult as { code?: string; server?: TerminalServerState }).code === "session_not_found" &&
      (killResult as { server?: TerminalServerState }).server !== "not_running";
    if (killResult.ok || missingSession) {
      // Stop capture only when termination is confirmed. A failed kill leaves
      // the session running. An archived namesake leaves the live owner's
      // rotation intact even when its stale row is removed.
      if (!notOursToKill) {
        this.deps.stopTranscriptRotation?.(session.sessionName);
        handledNames.set(session.sessionName, "ended");
      }
      // Success or already gone — update DB atomically
      // An older row never owns the node's binding: the newest row's kill outcome decides that.
      const writeOutcome = older
        ? this.deps.storage.stopSessionRow(session.sessionId, this.sessionRecords)
        : this.atomicNodeCleanup(session);
      if (writeOutcome.kind === "refused") {
        result.errors.push(`Failed to record stopped session '${session.sessionId}' (${session.sessionName}): ${writeOutcome.reason}`);
        c.killFailures++;
        return;
      }
      this.cleanupManagedGuidanceFileForNode(c.rigId, session.runtime, session.cwd, c.currentLiveGuidanceTargets(), session.sessionName);
      if (killResult.ok) result.sessionsKilled++;
    } else {
      // Real kill failure — don't update this node
      result.errors.push(`Kill failed for session '${session.sessionName}': ${(killResult as { message?: string }).message ?? "unknown"}`);
      c.killFailures++;
      handledNames.set(session.sessionName, "failed");
    }
  }

  /** Atomically record the supported stop and clear its binding. */
  private atomicNodeCleanup(session: LatestNodeSession): SeatWriteOutcome {
    return this.deps.storage.commitStoppedSeat(
      { sessionId: session.sessionId, nodeId: session.nodeId },
      this.sessionRecords,
    );
  }

  /** An explicit down also covers already-detached seats, but neither a stale
   * row nor an unavailable probe proves that its session is absent. */
  private async recordAlreadyStoppedIntent(rigId: RigId): Promise<void> {
    if (typeof this.deps.tmuxAdapter.probeSession !== "function") return;
    for (const row of this.deps.storage.unstoppedLatestEndedSessionsOfRig(rigId)) {
      const binding = this.sessionRecords.bindingOf(row.nodeId);
      if (binding && ((binding.attachmentType !== "tmux" && binding.attachmentType !== "hc") || binding.tmuxSession !== row.sessionName)) continue;
      try {
        if ((await this.deps.tmuxAdapter.probeSession(row.sessionName)).state !== "absent") continue;
      } catch {
        continue;
      }
      this.deps.storage.commitAlreadyStoppedSeatIfUnchanged(
        { rigId, sessionId: row.id, nodeId: row.nodeId, expectedBinding: binding },
        this.sessionRecords,
      );
    }
  }

  /** Atomically delete rig + persist rig.deleted event */
  private atomicDelete(rigId: RigId): void {
    deleteRigRecord({ transitions: rigRecordTransitionsOver(this.deps.rigRecords),
      broadcast: broadcastOver(this.deps.eventBus), ...(this.deps.simulatorLifecycle ? { simulators: this.deps.simulatorLifecycle } : {}) }, rigId);
  }

  /** Get latest session per node, filtered to live statuses.
   *  OPR.0.4.3.20 FR-4 — delegates to the shared session-records method so the
   *  teardown pre-down path and the periodic/manual snapshot refresh share ONE query. */
  private getLatestLiveSessions(rigId: RigId): LatestNodeSession[] {
    return this.sessionRecords.latestLiveSessionsOfRig(rigId);
  }

  private liveGuidanceTargets(rigId: RigId): Set<string> {
    const rows = this.deps.storage.otherActiveRigNodeCwds(rigId);
    const targets: Set<string> = new Set();
    for (const row of rows) {
      for (const target of this.guidanceTargetPaths(row.rigId, row.runtime, row.cwd, row.sessionName)) {
        targets.add(this.guidancePathKey(target.path));
      }
    }
    // A failed kill or inconclusive probe leaves this rig's session live.
    // Its file may also be shared with a sibling that stopped successfully.
    for (const session of [...this.getLatestLiveSessions(rigId), ...this.sessionRecords.olderLiveSessionsOfRig(rigId)]) {
      for (const target of this.guidanceTargetPaths(rigId, session.runtime, session.cwd, session.sessionName)) {
        targets.add(this.guidancePathKey(target.path));
      }
    }
    return targets;
  }

  private cleanupManagedGuidanceFiles(rigId: RigId, liveGuidanceTargets: ReadonlySet<string>): void {
    const rows = this.deps.storage.distinctNodeCwdsOfRig(rigId);
    for (const row of rows) {
      this.cleanupManagedGuidanceFileForNode(rigId, row.runtime, row.cwd, liveGuidanceTargets, row.sessionName);
    }
  }

  private guidanceTargetPaths(rigId: RigId, runtime: string | null, cwd: string | null, sessionName?: SessionName | null): { path: string; isSeatHome: boolean }[] {
    if (!runtime) return [];
    // #25 + #64 (U6 F2): clean ONLY the rig's selected managed-block destination.
    // A legacy-destination rig (`AGENTS.md` or null) NEVER touches `<seat_home>/AGENTS.md`
    // (which on Codex defaults to a symlink to shared `~/.codex/AGENTS.md`).
    if (runtime === "claude-code") {
      if (!cwd) return [];
      return [{ path: nodePath.join(cwd, this.deps.rigRepo.getRigClaudeManagedBlockFile(rigId) ?? DEFAULT_CLAUDE_MANAGED_BLOCK_FILE), isSeatHome: false }];
    }
    if (runtime === "codex" || runtime === "pi") {
      const dest = this.deps.rigRepo.getRigManagedBlockDestination(rigId, runtime);
      if (dest === "seat_home") {
        if (sessionName && this.deps.seatHomeAgentsPath) {
          const seatAgents = this.deps.seatHomeAgentsPath(runtime, sessionName);
          if (seatAgents) return [{ path: seatAgents, isSeatHome: true }];
        }
        return [];
      }
      return cwd ? [{ path: nodePath.join(cwd, "AGENTS.md"), isSeatHome: false }] : [];
    }
    return [];
  }

  private guidancePathKey(path: string): string {
    const resolved = nodePath.resolve(path);
    const identity = this.deps.files.fileIdentity(resolved);
    if (identity) {
      // File identity covers symlinks, hard links, and case aliases on a
      // case-insensitive volume without assuming all volumes behave alike.
      if (identity.ino !== 0) return `file:${String(identity.dev)}:${String(identity.ino)}`;
      return `path:${this.platform === "win32" ? identity.realPath.toLowerCase() : identity.realPath}`;
    }
    // Cleanup is a no-op for a missing file; keep a stable path key for it.
    return `path:${this.platform === "win32" ? resolved.toLowerCase() : resolved}`;
  }

  private cleanupManagedGuidanceFileForNode(rigId: RigId, runtime: string | null, cwd: string | null, liveGuidanceTargets: ReadonlySet<string>, sessionName?: SessionName | null): void {
    for (const target of this.guidanceTargetPaths(rigId, runtime, cwd, sessionName)) {
      if (liveGuidanceTargets.has(this.guidancePathKey(target.path))) continue;
      if (target.isSeatHome) {
        if (!this.deps.seatHomeFs) continue;
        stripSeatHomeManagedBlocks(this.deps.seatHomeFs, target.path);
        continue;
      }
      removeManagedBlocksFromFile(this.deps.files, target.path);
    }
  }
}
