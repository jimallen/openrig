import { broadcastOver, deleteRigRecord, rigRecordTransitionsOver, withRigLifecycleLease } from "./rig-record-lifecycle.js";
import type { RigRecords } from "./rig-records.js";
import type { RigDirectory } from "./rig-directory.js";
import type { RigRepository } from "./rig-repository.js";
import type { EventBus } from "./event-bus.js";
import type { SeatDelivery, SessionControl, SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { QueueRepository } from "./queue-repository.js";
import { SYSTEM_FALLBACK_ACTOR } from "./queue/ports.js";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "./session-records.js";
import { findSessionOwnerOtherThan } from "./session-ownership.js";
import { probePresence, type SessionPresence } from "./session-liveness.js";
import type { SimulatorLifecycle } from "./simulator-lifecycle.js";
import type { QitemId } from "./qitem-id.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import { isLiveSessionStatus } from "./session-status.js";
import type { NodeId } from "./node-id.js";
import { composeSeatName, type SessionName } from "./session-name.js";
import type { PersistedEvent } from "./rig-event-types.js";

interface FallbackValidationFailure {
  ok: false;
  code: "fallback_not_running" | "fallback_in_target";
  error: string;
}

export type UnclaimSessionResult =
  | {
      ok: true;
      rigId: RigId;
      nodeId: NodeId;
      logicalId: LogicalId;
      sessionId: string;
      sessionName: SessionName;
      /** OF-144 review F1: what was left as it was, and why (an older row whose tmux name a live row of the seat also carries). */
      warnings?: string[];
    }
  | {
      ok: false;
      code: "session_not_found" | "session_ambiguous";
      error: string;
    };

export type RemoveNodeResult =
  | {
      ok: true;
      rigId: RigId;
      nodeId: NodeId;
      logicalId: LogicalId;
      sessionsKilled: number;
      /** OF-66: older adopted (claimed) sessions the removal left running. */
      warnings?: string[];
      /** #174: the session name belonged to another node's seat (logical id @ rig), so it was kept. */
      sessionKeptFor?: string;
      fallbackDestination?: string | undefined;
      reroutedQitemIds: string[];
      /** workspaces-k5id (Jim, 2026-12-07): seat messages still open for the removed seat. The pump ends them undeliverable on its next pass
       *  and returns each to its sender with `seat <seat> was removed from rig <rig>`. */
      pendingMessageIds: string[];
      /** workspaces-k5id: messages the typing guard holds for the removed seat. They rejoin and end undeliverable on the next pump pass too. */
      heldMessageIds: string[];
    }
  | {
      ok: false;
      code: "rig_not_found" | "node_not_found" | "active_qitems" | "fallback_not_running" | "fallback_in_target" | "kill_failed";
      error: string;
      activeQitemIds?: QitemId[];
      fallbackDestination?: string | undefined;
      reroutedQitemIds?: string[];
    };

export type ReleaseRigResult =
  | {
      ok: true;
      status: "ok" | "partial";
      rigId: RigId;
      deleted: boolean;
      released: {
        nodeId: NodeId;
        logicalId: LogicalId;
        sessionId: string;
        sessionName: SessionName;
      }[];
      failed: {
        nodeId: NodeId;
        logicalId: LogicalId;
        sessionId: string | null;
        sessionName: SessionName | null;
        error: string;
      }[];
      /** OF-211: with `delete`, the seat messages still open for the rig's seats when its record was deleted. Unlike a removed seat (`rig remove`,
       *  `rig shrink`), a deleted rig has no seat left for a successor to take: the pump returns each to its sender ("no seat ... exists"). Empty when
       *  the rig was kept. */
      pendingMessageIds: string[];
      /** OF-211: the typing guard's held messages for those seats; they are returned the same way. */
      heldMessageIds: string[];
    }
  | {
      ok: false;
      code: "rig_not_found" | "contains_launched_nodes";
      error: string;
      launchedLogicalIds?: LogicalId[];
    };

export type ShrinkPodResult =
  | {
      ok: true;
      status: "ok" | "partial";
      rigId: RigId;
      podId: string;
      namespace: string;
      removedLogicalIds: LogicalId[];
      sessionsKilled: number;
      fallbackDestination?: string | undefined;
      reroutedQitemIds: string[];
      /** OF-211: the seat messages still open for the removed members (each removal reports its own, as `rig remove` does, OF-209). They are not
       *  closed: they wait for a successor at the same address and go back to their senders only if the rig is archived first. */
      pendingMessageIds: string[];
      /** OF-211: messages the typing guard holds for the removed members; they wait too. */
      heldMessageIds: string[];
      nodes: {
        nodeId: NodeId;
        logicalId: LogicalId;
        status: "removed" | "failed";
        sessionsKilled: number;
        warnings?: string[];
        error?: string;
      }[];
    }
  | {
      ok: false;
      code: "rig_not_found" | "pod_not_found" | "active_qitems" | "fallback_not_running" | "fallback_in_target" | "kill_failed";
      error: string;
      activeQitemIds?: QitemId[];
      fallbackDestination?: string | undefined;
      reroutedQitemIds?: string[];
    };

/** What removing or unclaiming a seat asks of its terminal: the delivery guard, the session's options, and ending the session. */
export type RigLifecycleTerminal = SeatDelivery & SessionControl & SessionLifecycle;

export interface SessionDetachCommit {
  readonly rigId: RigId;
  readonly nodeId: NodeId;
  readonly sessionId: string;
  readonly sessionName: SessionName;
  readonly clearBindingAndNodeClaim: boolean;
  readonly releaseSessionClaim: boolean;
}

export interface RigLifecycleStorage {
  commitSessionDetach(input: SessionDetachCommit): PersistedEvent | null;
  openMessageIdsFor(seats: readonly string[]): string[];
  heldMessageIdsFor(seats: readonly string[]): string[];
}

export interface RigLifecycleDeps {
  storage: RigLifecycleStorage;
  rigRepo: RigRepository;
  /** The Session aggregate's port (U12c): who else owns a tmux session name. Absent means unavailable: the first ownership question throws. */
  sessionRecords?: SessionRecords | undefined;
  eventBus: EventBus;
  /** The rig record's atomic writes (the delete commit); checked at the SQLite composition edge. */
  rigRecords: RigRecords;
  queueRepo: QueueRepository;
  /** The rig's topology by reference (U12d-2): which seat or pod a reference names, who is in a pod, what releasing a rig lets go of. */
  rigDirectory: RigDirectory;
  tmuxAdapter?: RigLifecycleTerminal;
  /** Which terminal host the daemon runs on (the HostEnvironment startup.ts builds). */
  host: Pick<HostEnvironment, "hostKind">;
  /** OF-208: erases a removed seat's attributed, shut-down simulators after the delete committed. */
  simulatorLifecycle?: SimulatorLifecycle | undefined;
  worktreeWarnings?: (rigId: RigId, nodeId: NodeId, sessionNames: readonly string[]) => Promise<string[]>;
}

export class RigLifecycleService {
  private readonly storage: RigLifecycleStorage;
  private readonly rigRepo: RigRepository;
  private readonly sessionRecords: SessionRecords;
  private readonly eventBus: EventBus;
  private readonly rigRecords: RigRecords;
  private readonly queueRepo: QueueRepository;
  private readonly rigDirectory: RigDirectory;
  private readonly tmuxAdapter: RigLifecycleTerminal | null;
  private readonly host: Pick<HostEnvironment, "hostKind">;
  private readonly simulatorLifecycle: SimulatorLifecycle | null;
  private readonly worktreeWarnings: RigLifecycleDeps["worktreeWarnings"];

  constructor(deps: RigLifecycleDeps) {
    this.rigRecords = deps.rigRecords;
    this.storage = deps.storage;
    this.rigRepo = deps.rigRepo;
    this.sessionRecords = deps.sessionRecords ?? UNAVAILABLE_SESSION_RECORDS;
    this.eventBus = deps.eventBus;
    this.queueRepo = deps.queueRepo;
    this.rigDirectory = deps.rigDirectory;
    this.tmuxAdapter = deps.tmuxAdapter ?? null;
    this.host = deps.host;
    this.simulatorLifecycle = deps.simulatorLifecycle ?? null;
    this.worktreeWarnings = deps.worktreeWarnings;
  }

  async unclaimSession(sessionRef: string): Promise<UnclaimSessionResult> {
    const { exact, matches } = this.sessionRecords.claimedSessions(sessionRef);

    const [session] = matches;
    if (!session) {
      return { ok: false, code: "session_not_found", error: `Claimed session '${sessionRef}' not found.` };
    }
    if (!exact && matches.length > 1) {
      return {
        ok: false,
        code: "session_ambiguous",
        error: `Session '${sessionRef}' is ambiguous. Use the session ID instead.`,
      };
    }

    // The seat's attachment belongs to its latest session. Resolve the row again under the same lifecycle lease used by
    // replacement operations so neither the ownership decision nor the terminal writes can race a new occupant.
    const guard = this.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(session.nodeId)) {
      return guard.lifecycle([session.nodeId], () => this.unclaimSession(session.sessionId));
    }
    // OF-144: the node's binding, its tmux options and its discovery claims belong to the seat's LATEST row. An older
    // adopted row (one rig down detached, or one still live behind a newer occupant) owns none of them: releasing it
    // ends that row and frees that tmux session's discovery record, and leaves the seat's current occupant alone.
    const bound = this.sessionRecords.latestSessionIdByCreation(session.nodeId) === session.sessionId;
    // A discovery record is keyed by tmux name, so another live row with the same name keeps it claimed.
    const sharedLiveName = !bound && this.sessionRecords.hasOtherLiveSessionNamed(session.nodeId, session.sessionId, session.sessionName);

    // Best-effort: remove the seat marks from the adopted session.
    if (bound && this.tmuxAdapter && session.tmuxSession) {
      await this.tmuxAdapter.clearSeatIdentity(session.tmuxSession);
    }

    const persisted = this.storage.commitSessionDetach({
      rigId: session.rigId,
      nodeId: session.nodeId,
      sessionId: session.sessionId,
      sessionName: session.sessionName,
      clearBindingAndNodeClaim: bound,
      releaseSessionClaim: !bound && !sharedLiveName,
    });

    if (persisted !== null) this.eventBus.notifySubscribers(persisted);

    return {
      ok: true,
      rigId: session.rigId,
      nodeId: session.nodeId,
      logicalId: session.logicalId,
      sessionId: session.sessionId,
      sessionName: session.sessionName,
      ...(sharedLiveName ? { warnings: [`Session '${session.sessionName}' is also held by a live row of this seat, so its discovery record was left claimed for that row; release that row to free it.`] } : {}),
    };
  }

  async releaseRig(rigId: RigId, opts?: { delete?: boolean }): Promise<ReleaseRigResult> {
    // INV-RIG-LIFECYCLE-LEASE (workspaces-jjsga, F264): hold a rig-wide recursive lifecycle lease across
    // all nodes of the rig during release + optional deletion so concurrent launches cannot interleave.
    return withRigLifecycleLease(
      this.tmuxAdapter?.deliveryGuard,
      () => this.rigRepo.getRig(rigId)?.nodes.map((node) => node.id) ?? null,
      async () => {
        const rig = this.rigRepo.getRig(rigId);
        if (!rig) {
          return { ok: false, code: "rig_not_found", error: `Rig '${rigId}' not found.` };
        }

        const rows = this.rigDirectory.releaseRows(rigId);

        const launchedLogicalIds = rows
          .filter((row) => row.sessionId && row.sessionOrigin === "launched")
          .map((row) => row.logicalId);
        if (launchedLogicalIds.length > 0) {
          return {
            ok: false,
            code: "contains_launched_nodes",
            error: "Rig contains launched nodes and cannot be released safely. Use rig down for OpenRig-launched rigs.",
            launchedLogicalIds,
          };
        }

        const released: {
          nodeId: NodeId;
          logicalId: LogicalId;
          sessionId: string;
          sessionName: SessionName;
        }[] = [];
        const failed: {
          nodeId: NodeId;
          logicalId: LogicalId;
          sessionId: string | null;
          sessionName: SessionName | null;
          error: string;
        }[] = [];

        for (const row of rows) {
          if (!row.sessionId || row.sessionOrigin !== "claimed") continue;
          const result = await this.unclaimSession(row.sessionId);
          if (result.ok) {
            released.push({
              nodeId: result.nodeId,
              logicalId: result.logicalId,
              sessionId: result.sessionId,
              sessionName: result.sessionName,
            });
          } else {
            failed.push({
              nodeId: row.nodeId,
              logicalId: row.logicalId,
              sessionId: row.sessionId,
              sessionName: row.sessionName,
              error: result.error,
            });
          }
        }

        let deleted = false;
        let pendingMessageIds: string[] = [];
        let heldMessageIds: string[] = [];
        if (failed.length === 0 && opts?.delete) {
          // INV-RIG-LIFECYCLE-RELEASE-NO-LAUNCHED (workspaces-jjsga, F264): re-check after tmux awaits
          // that no launched node appeared before deleting the rig (even when deliveryGuard is absent).
          const postRows = this.rigDirectory.releaseRows(rigId);
          const postLaunchedLogicalIds = postRows
            .filter((row) => row.sessionId && row.sessionOrigin === "launched")
            .map((row) => row.logicalId);
          if (postLaunchedLogicalIds.length > 0) {
            return {
              ok: false,
              code: "contains_launched_nodes",
              error: "Rig contains launched nodes and cannot be released safely. Use rig down for OpenRig-launched rigs.",
              launchedLogicalIds: postLaunchedLogicalIds,
            };
          }
          // OF-211: read what is still open for the rig's seats before the record goes (the same seat names `removeNode` reads, OF-209).
          const seatNames = [...new Set([...rows, ...postRows].flatMap((row) => [
            ...(row.sessionName ? [row.sessionName] : []),
            composeSeatName(row.logicalId, rig.rig.name),
          ]))];
          pendingMessageIds = this.storage.openMessageIdsFor(seatNames);
          heldMessageIds = this.storage.heldMessageIdsFor(seatNames);
          deleted = deleteRigRecord({ transitions: rigRecordTransitionsOver(this.rigRecords),
            broadcast: broadcastOver(this.eventBus), ...(this.simulatorLifecycle ? { simulators: this.simulatorLifecycle } : {}) }, rigId).changed;
        }

        return {
          ok: true,
          status: failed.length > 0 ? "partial" : "ok",
          rigId,
          deleted,
          released,
          failed,
          pendingMessageIds,
          heldMessageIds,
        };
      },
    );
  }

  async removeNode(
    rigId: RigId,
    nodeRef: string,
    opts?: { fallbackDestination?: string | undefined },
  ): Promise<RemoveNodeResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: `Rig '${rigId}' not found.` };
    }

    const node = this.rigDirectory.resolveSeat(rigId, nodeRef);
    if (!node) {
      return { ok: false, code: "node_not_found", error: `Node '${nodeRef}' not found in rig '${rigId}'.` };
    }

    const guard = this.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(node.nodeId)) return guard.lifecycle([node.nodeId], () => this.removeNode(rigId, nodeRef, opts));

    const fallbackDestination = opts?.fallbackDestination;
    if (fallbackDestination !== undefined) {
      const invalidFallback = await this.validateFallbackDestination(fallbackDestination, new Set([node.nodeId]));
      if (invalidFallback) return invalidFallback;
    }

    // #174: a session name can be reused by another rig's live seat (for example an archived duplicate
    // of a live rig). When another unarchived node owns the name, that session and the queue work
    // addressed to it are the other seat's: removal neither kills it nor routes its work. Owners in
    // archived rigs don't count, since archiving keeps their stale bindings.
    const sessionOwner = node.latestSessionName
      ? findSessionOwnerOtherThan(this.sessionRecords, node.latestSessionName, node.nodeId, { countReleased: true, ignoreArchived: true })
      : null;
    const checkedSessionNames = this.ownedQitemSessionNames(rig.rig.name, node);
    const activeQitemIds = this.activeQitemIdsForSessionNames(checkedSessionNames, [node.nodeId]);
    if (activeQitemIds.length > 0 && fallbackDestination === undefined) {
      return {
        ok: false,
        code: "active_qitems",
        activeQitemIds,
        error: this.activeQitemsError(
          `Node '${node.logicalId}' still has active queue work addressed to '${checkedSessionNames.join("', '")}'.`,
          activeQitemIds,
          "removing the node",
        ),
      };
    }

    if (fallbackDestination !== undefined) {
      for (const qitemId of activeQitemIds) {
        this.queueRepo.routeToFallback(qitemId, fallbackDestination, `explicit fallback while removing node ${node.logicalId}`, SYSTEM_FALLBACK_ACTOR);
      }
    }

    // workspaces-k5id: seat messages still open for this seat; the pump ends them undeliverable on its next pass (`SeatFate.gone`).
    const seatNames = [...new Set([
      ...(node.latestSessionName ? [node.latestSessionName] : []),
      composeSeatName(node.logicalId, rig.rig.name),
    ])];
    const pendingMessageIds = this.storage.openMessageIdsFor(seatNames);
    const heldMessageIds = this.storage.heldMessageIdsFor(seatNames);

    // OF-66: the node's OLDER live rows (an older occupant that outlived a newer row) are its sessions too, and
    // deleting the node would orphan them in tmux. The rule is the one `rig down` and `rig seat stop` use.
    const olderSessionNames = this.olderSessionNamesToKill(node);
    const preserveDetachedClaimedSession = node.latestSessionOrigin === "claimed" && node.latestSessionStatus === "detached";
    // OF-155 (Jim, 2026-10-28): a live adopted session is not OpenRig's to kill, here as in rig down and rig seat stop.
    const keepLiveAdoptedSession = node.latestSessionOrigin === "claimed" && isLiveSessionStatus(node.latestSessionStatus ?? "");
    const keepSession = preserveDetachedClaimedSession || keepLiveAdoptedSession || sessionOwner !== null;

    let sessionsKilled = 0;
    // The older (already superseded) sessions go first: if one cannot be killed the removal is refused with the seat's
    // working newest session still alive.
    const olderDetached: string[] = [];
    for (const name of olderSessionNames) {
      const kill = await this.tmuxAdapter?.killSession(name);
      if (kill && !kill.ok && kill.code !== "session_not_found") {
        return {
          ok: false,
          code: "kill_failed",
          error: `Failed to kill older session '${name}' of node '${node.logicalId}': ${kill.message}${olderDetached.length > 0 ? ` (older sessions ${olderDetached.map((n) => `'${n}'`).join(", ")} were already killed; the seat's current session is untouched; retry to finish removing it)` : ""}`,
          fallbackDestination,
          reroutedQitemIds: activeQitemIds,
        };
      }
      if (!kill || kill.ok) sessionsKilled++;
      olderDetached.push(name);
    }
    // INV-RIG-LIFECYCLE-HONEST-DETACH (workspaces-jjsga, F273): emit session.detached only when the
    // seat's latest session was actually live or a live tmux session was killed (never for already
    // exited/detached/superseded rows whose kill was a session_not_found no-op).
    const latestSessionWasLive = isLiveSessionStatus(node.latestSessionStatus ?? "");
    let latestSessionDetached = false;
    if (node.latestSessionName && !keepSession) {
      const kill = await this.tmuxAdapter?.killSession(node.latestSessionName);
      if (kill && !kill.ok && kill.code !== "session_not_found") {
        return {
          ok: false,
          code: "kill_failed",
          // OF-116 R2: older sessions are killed first, so say when the failure leaves them already gone.
          error: `Failed to kill session '${node.latestSessionName}': ${kill.message}${olderDetached.length > 0 ? ` (older sessions ${olderDetached.map((n) => `'${n}'`).join(", ")} were already killed; retry to finish removing the node)` : ""}`,
          fallbackDestination,
          reroutedQitemIds: activeQitemIds,
        };
      }
      if (kill ? kill.ok : latestSessionWasLive) {
        sessionsKilled += 1;
        latestSessionDetached = true;
      } else if (latestSessionWasLive) {
        latestSessionDetached = true;
      }
    }
    // OF-116 R3: an adopted older row that carries the newest row's name is not "left running" when that newest session
    // was just killed (it is the same tmux session).
    const adoptedOlderNames = this.sessionRecords.claimedLiveNamesExcept(node.nodeId, node.latestSessionId ?? "")
      .filter((name) => keepSession || name !== node.latestSessionName);

    const removedSeats = this.simulatorLifecycle?.seatsForRemoval(rigId, node.nodeId) ?? [];
    const seatTreeWarnings = await this.worktreeWarnings?.(rigId, node.nodeId, [...seatNames, ...olderSessionNames]).catch((err: unknown) => [`Could not inspect seat worktrees: ${err instanceof Error ? err.message : String(err)}`]) ?? [];
    // The newest session's detach is stored first, then each older one's, then node.removed and the roster, in one commit (RigRecords.removeNode).
    const events = this.rigRecords.removeNode(rigId, node.nodeId, [
      ...(node.latestSessionName && latestSessionDetached ? [node.latestSessionName] : []),
      ...olderDetached,
    ]);
    for (const event of events) this.eventBus.notifySubscribers(event);
    // OF-208: the node row is gone; erase its attributed, shut-down simulators (queued, never throws, never delays this reply).
    void this.simulatorLifecycle?.eraseForRemovedSeats(removedSeats, "seat_removed");

    return {
      ok: true,
      rigId,
      nodeId: node.nodeId,
      logicalId: node.logicalId,
      sessionsKilled,
      ...(adoptedOlderNames.length > 0 || keepLiveAdoptedSession || seatTreeWarnings.length > 0 ? { warnings: [
        ...(keepLiveAdoptedSession ? [typeof node.latestSessionName === "string"
          ? `Session '${node.latestSessionName}' was adopted (origin=claimed), not launched by OpenRig: the node was removed and its tmux session was left running. It is yours to stop: end it yourself if it is no longer wanted.`
          : "An adopted session was left running, but its name is unavailable. It is yours to stop: end it yourself if it is no longer wanted."] : []),
        ...adoptedOlderNames.map((n) => `Older session '${n}' was adopted (origin=claimed), not launched by OpenRig: the node was removed and its tmux session was left running.`),
        ...seatTreeWarnings,
      ] } : {}),
      ...(sessionOwner ? { sessionKeptFor: `${sessionOwner.logicalId}@${sessionOwner.rigName}` } : {}),
      ...(fallbackDestination !== undefined ? { fallbackDestination } : {}),
      reroutedQitemIds: activeQitemIds,
      pendingMessageIds,
      heldMessageIds,
    };
  }

  async shrinkPod(
    rigId: RigId,
    podRef: string,
    opts?: { fallbackDestination?: string | undefined },
  ): Promise<ShrinkPodResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: `Rig '${rigId}' not found.` };
    }

    const pod = this.rigDirectory.resolvePod(rigId, podRef);
    if (!pod) {
      return { ok: false, code: "pod_not_found", error: `Pod '${podRef}' not found in rig '${rigId}'.` };
    }

    const nodes = this.rigDirectory.podMembers(rigId, pod.id);

    const guard = this.tmuxAdapter?.deliveryGuard;
    const ids = nodes.map(node => node.id);
    if (guard && ids.some(id => !guard.ownsLifecycle(id))) return guard.lifecycle(ids, () => this.shrinkPod(rigId, podRef, opts));

    const fallbackDestination = opts?.fallbackDestination;
    if (fallbackDestination !== undefined) {
      const invalidFallback = await this.validateFallbackDestination(
        fallbackDestination,
        new Set(nodes.map((node) => node.id)),
      );
      if (invalidFallback) return invalidFallback;
    }

    // #141: the same ownership rule as removeNode, applied to the whole shrink target. A member's session name
    // that an unarchived node OUTSIDE the target owns (for example the live replacement of an archived
    // generation) addresses that node's work, which this shrink neither counts nor reroutes. Another member of
    // the target sharing the name doesn't take the name's work out of this check.
    const activeQitemIds = this.activeQitemIdsForSessionNames(
      nodes.flatMap((node) => this.ownedQitemSessionNames(
        rig.rig.name,
        { nodeId: node.id, logicalId: node.logicalId, latestSessionId: node.latestSessionId, latestSessionName: node.latestSessionName },
        ids,
      )),
      ids,
    );
    if (activeQitemIds.length > 0 && fallbackDestination === undefined) {
      return {
        ok: false,
        code: "active_qitems",
        activeQitemIds,
        error: this.activeQitemsError(
          `Pod '${pod.namespace}' still has active queue work addressed to members being removed.`,
          activeQitemIds,
        ),
      };
    }

    if (fallbackDestination !== undefined) {
      for (const qitemId of activeQitemIds) {
        this.queueRepo.routeToFallback(qitemId, fallbackDestination, `explicit fallback while shrinking pod ${pod.namespace}`, SYSTEM_FALLBACK_ACTOR);
      }
    }

    let sessionsKilled = 0;
    const removedLogicalIds: LogicalId[] = [];
    const pendingMessageIds: string[] = [];
    const heldMessageIds: string[] = [];
    const nodeOutcomes: {
      nodeId: NodeId;
      logicalId: LogicalId;
      status: "removed" | "failed";
      sessionsKilled: number;
      sessionKeptFor?: string;
      warnings?: string[];
      error?: string;
    }[] = [];
    for (const node of nodes) {
      const removed = await this.removeNode(rigId, node.id);
      if (!removed.ok) {
        const error = removed.code === "node_not_found"
          ? `Node '${node.logicalId}' disappeared while shrinking pod '${pod.namespace}'.`
          : removed.error;

        if (removedLogicalIds.length > 0) {
          nodeOutcomes.push({
            nodeId: node.id,
            logicalId: node.logicalId,
            status: "failed",
            sessionsKilled: 0,
            error,
          });
          return {
            ok: true,
            status: "partial",
            rigId,
            podId: pod.id,
            namespace: pod.namespace,
            removedLogicalIds,
            sessionsKilled,
            fallbackDestination,
            reroutedQitemIds: activeQitemIds,
            pendingMessageIds,
            heldMessageIds,
            nodes: nodeOutcomes,
          };
        }

        if (removed.code === "rig_not_found") {
          return {
            ok: false,
            code: "rig_not_found",
            error: removed.error,
            fallbackDestination,
            reroutedQitemIds: activeQitemIds,
          };
        }
        if (removed.code === "node_not_found") {
          return {
            ok: false,
            code: "kill_failed",
            error,
            fallbackDestination,
            reroutedQitemIds: activeQitemIds,
          };
        }
        return {
          ok: false,
          code: "kill_failed",
          error,
          fallbackDestination,
          reroutedQitemIds: activeQitemIds,
        };
      }
      sessionsKilled += removed.sessionsKilled;
      removedLogicalIds.push(removed.logicalId);
      pendingMessageIds.push(...removed.pendingMessageIds);
      heldMessageIds.push(...removed.heldMessageIds);
      nodeOutcomes.push({
        nodeId: removed.nodeId,
        logicalId: removed.logicalId,
        status: "removed",
        sessionsKilled: removed.sessionsKilled,
        ...(removed.sessionKeptFor ? { sessionKeptFor: removed.sessionKeptFor } : {}),
        ...(removed.warnings ? { warnings: removed.warnings } : {}),
      });
    }

    const podDeleted = this.rigRecords.deletePod(rigId, pod.id);
    if (podDeleted.event) this.eventBus.notifySubscribers(podDeleted.event);

    return {
      ok: true,
      status: "ok",
      rigId,
      podId: pod.id,
      namespace: pod.namespace,
      removedLogicalIds,
      sessionsKilled,
      ...(fallbackDestination !== undefined ? { fallbackDestination } : {}),
      reroutedQitemIds: activeQitemIds,
      pendingMessageIds,
      heldMessageIds,
      nodes: nodeOutcomes,
    };
  }

  /** workspaces-kxaj (Gap A): session names whose active queue work belongs to this node. Includes the
   *  canonical composed seat name so an unlaunched seat (latestSessionName === null) cannot bypass the
   *  --fallback check, while still honoring #174/#141 ownership by another unarchived live node. */
  private ownedQitemSessionNames(
    rigName: string,
    node: { nodeId: NodeId; logicalId: LogicalId; latestSessionId: string | null; latestSessionName: SessionName | null },
    excludeNodeIds?: readonly NodeId[],
  ): string[] {
    const ownerOpts = {
      countReleased: true,
      ignoreArchived: true,
      ...(excludeNodeIds ? { excludeNodeIds } : {}),
    };
    const candidates = [
      ...(node.latestSessionName ? [node.latestSessionName] : []),
      composeSeatName(node.logicalId, rigName),
    ];
    const owned = candidates.filter((name, index) =>
      candidates.indexOf(name) === index
      && !findSessionOwnerOtherThan(this.sessionRecords, name, node.nodeId, ownerOpts),
    );
    return [...new Set([...owned, ...this.olderSessionNamesToKill(node, excludeNodeIds)])];
  }

  private activeQitemIdsForSessionNames(sessionNames: string[], ownedNodeIds?: readonly NodeId[]): QitemId[] {
    const uniqueSessionNames = [...new Set(sessionNames)];
    if (uniqueSessionNames.length === 0) return [];
    return this.queueRepo.itemReads.activeIdsForDestinations(uniqueSessionNames, ownedNodeIds);
  }

  private activeQitemsError(subject: string, activeQitemIds: string[], before = "removal"): string {
    const fallbackCommands = activeQitemIds
      .map((qitemId) => `rig queue fallback ${qitemId} --destination <live-seat>`)
      .join("\n");
    return `${subject} Reroute each qitem before ${before}:\n${fallbackCommands}`;
  }

  private async validateFallbackDestination(
    fallbackDestination: string,
    targetNodeIds: Set<string>,
  ): Promise<FallbackValidationFailure | null> {
    const row = this.sessionRecords.fallbackSession(fallbackDestination);

    if (row?.status !== "running") {
      return {
        ok: false,
        code: "fallback_not_running",
        error: `Fallback destination '${fallbackDestination}' is not a currently running seat. No queue or topology changes were made.`,
      };
    }
    if (targetNodeIds.has(row.nodeId)) {
      return {
        ok: false,
        code: "fallback_in_target",
        error: `Fallback destination '${fallbackDestination}' belongs to '${row.logicalId}', which is part of the removal target. No queue or topology changes were made.`,
      };
    }
    // The classified probe: a host that does not answer is not a seat that is not running (OF-177). Both refuse (nothing is
    // changed), but each says what it knows.
    let presence: SessionPresence = "absent";
    if (this.tmuxAdapter) {
      try { presence = await probePresence(this.tmuxAdapter, this.host, fallbackDestination); } catch { presence = "unknown"; }
    }
    if (presence === "unknown") {
      return {
        ok: false,
        code: "fallback_not_running",
        error: `Fallback destination '${fallbackDestination}' could not be checked: the seat host did not answer, so whether it is running is not known. No queue or topology changes were made. Retry once the host is reachable.`,
      };
    }
    if (presence === "absent") {
      return {
        ok: false,
        code: "fallback_not_running",
        error: `Fallback destination '${fallbackDestination}' is not a currently running seat. No queue or topology changes were made.`,
      };
    }
    return null;
  }

  /** OF-66: the tmux names of a node's OLDER live (running / idle / unknown) rows that removing it must also kill:
   *  not an adopted (`claimed`) session, which is not OpenRig's to kill (`rig seat stop` refuses it); not a name another
   *  live node owns (the name is only a historical label); not the latest row's own name (its kill covers it); each
   *  name once. */
  private olderSessionNamesToKill(node: { nodeId: NodeId; latestSessionId: string | null; latestSessionName: SessionName | null }, excludeNodeIds: readonly string[] = []): string[] {
    if (!node.latestSessionId) return [];
    const rows = this.sessionRecords.liveSessionsOfSeatExcept(node.nodeId, node.latestSessionId);
    // OF-116 N3: a launched row that carries the name of one of the node's adopted rows is not a second session: the name
    // is the person's, so it is not killed through the launched row either.
    const adoptedNames = new Set(rows.filter((row) => row.origin === "claimed").map((row) => row.sessionName));
    const names: string[] = [];
    for (const row of rows) {
      if (row.origin === "claimed" || adoptedNames.has(row.sessionName) || row.sessionName === node.latestSessionName || names.includes(row.sessionName)) continue;
      if (findSessionOwnerOtherThan(this.sessionRecords, row.sessionName, node.nodeId, { countReleased: true, ignoreArchived: true, excludeNodeIds }) !== null) continue;
      names.push(row.sessionName);
    }
    return names;
  }
}
