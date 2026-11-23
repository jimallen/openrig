import type Database from "better-sqlite3";
import { findLatestSessionNameMatch } from "./latest-session-name-match.js";
import { broadcastOver, deleteRigRecord, rigRecordTransitionsOver } from "./rig-record-lifecycle.js";
import type { RigRecords } from "./rig-records.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { EventBus } from "./event-bus.js";
import type { SeatDelivery, SessionControl, SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { QueueRepository } from "./queue-repository.js";
import { findOtherSessionOwner } from "./session-owner.js";
import { heldMessageIdsFor, openMessageIdsFor } from "./seat-messaging/message-store.js";
import { probePresence, type SessionPresence } from "./session-liveness.js";
import type { SimulatorLifecycle } from "./simulator-lifecycle.js";
import type { QitemId } from "./qitem-id.js";
import { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import { isLiveSessionStatus, LIVE_SESSION_STATUSES, sqlStatusList } from "./session-status.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

type ClaimedSessionRow = {
  session_id: string;
  session_name: SessionName;
  node_id: NodeId;
  rig_id: RigId;
  logical_id: LogicalId;
  tmux_session: SessionName | null;
};

type NodeLifecycleRow = {
  node_id: NodeId;
  rig_id: RigId;
  logical_id: LogicalId;
  pod_id: string | null;
  tmux_session: SessionName | null;
  latest_session_id: string | null;
  latest_session_name: SessionName | null;
  latest_session_status: string | null;
  latest_session_origin: string | null;
};

type RigReleaseRow = {
  node_id: NodeId;
  logical_id: LogicalId;
  session_id: string | null;
  session_name: SessionName | null;
  session_origin: string | null;
};

type FallbackValidationFailure = {
  ok: false;
  code: "fallback_not_running" | "fallback_in_target";
  error: string;
};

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
      fallbackDestination?: string;
      reroutedQitemIds: string[];
      /** OF-209: seat messages still open for the removed seat. They are not closed: they wait for a successor at the same address and go back to
       *  their senders only if the rig is archived first. */
      pendingMessageIds: string[];
      /** OF-209 review F2: messages the typing guard holds for the removed seat. They wait too (the pump keeps a held copy for a vacant seat). */
      heldMessageIds: string[];
    }
  | {
      ok: false;
      code: "rig_not_found" | "node_not_found" | "active_qitems" | "fallback_not_running" | "fallback_in_target" | "kill_failed";
      error: string;
      activeQitemIds?: QitemId[];
      fallbackDestination?: string;
      reroutedQitemIds?: string[];
    };

export type ReleaseRigResult =
  | {
      ok: true;
      status: "ok" | "partial";
      rigId: RigId;
      deleted: boolean;
      released: Array<{
        nodeId: NodeId;
        logicalId: LogicalId;
        sessionId: string;
        sessionName: SessionName;
      }>;
      failed: Array<{
        nodeId: NodeId;
        logicalId: LogicalId;
        sessionId: string | null;
        sessionName: SessionName | null;
        error: string;
      }>;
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
      fallbackDestination?: string;
      reroutedQitemIds: string[];
      /** OF-211: the seat messages still open for the removed members (each removal reports its own, as `rig remove` does, OF-209). They are not
       *  closed: they wait for a successor at the same address and go back to their senders only if the rig is archived first. */
      pendingMessageIds: string[];
      /** OF-211: messages the typing guard holds for the removed members; they wait too. */
      heldMessageIds: string[];
      nodes: Array<{
        nodeId: NodeId;
        logicalId: LogicalId;
        status: "removed" | "failed";
        sessionsKilled: number;
        error?: string;
      }>;
    }
  | {
      ok: false;
      code: "rig_not_found" | "pod_not_found" | "active_qitems" | "fallback_not_running" | "fallback_in_target" | "kill_failed";
      error: string;
      activeQitemIds?: QitemId[];
      fallbackDestination?: string;
      reroutedQitemIds?: string[];
    };

/** What removing or unclaiming a seat asks of its terminal: the delivery guard, the session's options, and ending the session. */
export type RigLifecycleTerminal = SeatDelivery & SessionControl & SessionLifecycle;

interface RigLifecycleDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  discoveryRepo: DiscoveryRepository;
  eventBus: EventBus;
  /** The rig record's atomic writes (the delete commit); it must write on `db` (checked at construction). */
  rigRecords: RigRecords;
  queueRepo: QueueRepository;
  tmuxAdapter?: RigLifecycleTerminal;
  /** Which terminal host the daemon runs on (the HostEnvironment startup.ts builds). */
  host: Pick<HostEnvironment, "hostKind">;
  /** OF-208: erases a removed seat's attributed, shut-down simulators after the delete committed. */
  simulatorLifecycle?: SimulatorLifecycle;
}

export class RigLifecycleService {
  readonly db: Database.Database;
  private readonly rigRepo: RigRepository;
  private readonly sessionRegistry: SessionRegistry;
  private readonly discoveryRepo: DiscoveryRepository;
  private readonly eventBus: EventBus;
  private readonly rigRecords: RigRecords;
  private readonly queueRepo: QueueRepository;
  private readonly tmuxAdapter: RigLifecycleTerminal | null;
  private readonly host: Pick<HostEnvironment, "hostKind">;
  private readonly simulatorLifecycle: SimulatorLifecycle | null;

  constructor(deps: RigLifecycleDeps) {
    if (deps.db !== deps.rigRepo.db) throw new Error("RigLifecycleService: rigRepo must share the same db handle");
    if (deps.db !== deps.sessionRegistry.db) throw new Error("RigLifecycleService: sessionRegistry must share the same db handle");
    if (!deps.discoveryRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: discoveryRepo must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("RigLifecycleService: eventBus must share the same db handle");
    if (deps.db !== deps.queueRepo.db) throw new Error("RigLifecycleService: queueRepo must share the same db handle");
    if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRecords must share the same db handle");
    this.rigRecords = deps.rigRecords;
    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.discoveryRepo = deps.discoveryRepo;
    this.eventBus = deps.eventBus;
    this.queueRepo = deps.queueRepo;
    this.tmuxAdapter = deps.tmuxAdapter ?? null;
    this.host = deps.host;
    this.simulatorLifecycle = deps.simulatorLifecycle ?? null;
  }

  async unclaimSession(sessionRef: string): Promise<UnclaimSessionResult> {
    const exactId = this.db.prepare(`
      SELECT s.id AS session_id, s.session_name, n.id AS node_id, n.rig_id, n.logical_id, b.tmux_session
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.id = ?
        AND s.origin = 'claimed'
      LIMIT 1
    `).get(sessionRef) as ClaimedSessionRow | undefined;

    const matches = exactId
      ? [exactId]
      : this.db.prepare(`
          SELECT s.id AS session_id, s.session_name, n.id AS node_id, n.rig_id, n.logical_id, b.tmux_session
          FROM sessions s
          JOIN nodes n ON n.id = s.node_id
          LEFT JOIN bindings b ON b.node_id = n.id
          WHERE s.session_name = ?
            AND s.origin = 'claimed'
          ORDER BY s.created_at DESC, s.id DESC
        `).all(sessionRef) as ClaimedSessionRow[];

    if (matches.length === 0) {
      return { ok: false, code: "session_not_found", error: `Claimed session '${sessionRef}' not found.` };
    }
    if (!exactId && matches.length > 1) {
      return {
        ok: false,
        code: "session_ambiguous",
        error: `Session '${sessionRef}' is ambiguous. Use the session ID instead.`,
      };
    }

    const session = matches[0]!;
    // OF-144: the node's binding, its tmux options and its discovery claims belong to the seat's LATEST row. An older
    // adopted row (one rig down detached, or one still live behind a newer occupant) owns none of them: releasing it
    // ends that row and frees that tmux session's discovery record, and leaves the seat's current occupant alone.
    const latest = this.db.prepare(
      "SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(session.node_id) as { id: string } | undefined;
    const bound = latest?.id === session.session_id;
    // A discovery record is keyed by tmux name, not by row. When another live row of this node carries the same name (the
    // session was adopted again), the record cannot be told apart from that row's, so it stays claimed (review F1).
    const sharedLiveName = !bound && this.db.prepare(
      `SELECT 1 FROM sessions WHERE node_id = ? AND id <> ? AND session_name = ? AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) LIMIT 1`,
    ).get(session.node_id, session.session_id, session.session_name) !== undefined;

    // Best-effort: clear OpenRig-owned tmux metadata from the adopted session.
    if (bound && this.tmuxAdapter && session.tmux_session) {
      const keys = [
        "@rigged_node_id",
        "@rigged_session_name",
        "@rigged_rig_id",
        "@rigged_rig_name",
        "@rigged_logical_id",
      ];
      for (const key of keys) {
        try {
          await this.tmuxAdapter.setSessionOption(session.tmux_session, key, "");
        } catch {
          // best-effort only
        }
      }
    }

    let persistedSeq = 0;
    let persistedAt = "";
    const tx = this.db.transaction(() => {
      this.sessionRegistry.markDetached(session.session_id);
      if (bound) {
        this.sessionRegistry.clearBinding(session.node_id);
        this.discoveryRepo.releaseClaimByNodeId(session.node_id);
      } else if (!sharedLiveName) {
        this.discoveryRepo.releaseClaimByNodeAndSession(session.node_id, session.session_name);
      }
      const event = this.eventBus.persistWithinTransaction({
        type: "session.detached",
        rigId: session.rig_id,
        nodeId: session.node_id,
        sessionName: session.session_name,
      });
      persistedSeq = event.seq;
      persistedAt = event.createdAt;
    });
    tx();

    this.eventBus.notifySubscribers({
      type: "session.detached",
      rigId: session.rig_id,
      nodeId: session.node_id,
      sessionName: session.session_name,
      seq: persistedSeq,
      createdAt: persistedAt,
    });

    return {
      ok: true,
      rigId: session.rig_id,
      nodeId: session.node_id,
      logicalId: session.logical_id,
      sessionId: session.session_id,
      sessionName: session.session_name,
      ...(sharedLiveName ? { warnings: [`Session '${session.session_name}' is also held by a live row of this seat, so its discovery record was left claimed for that row; release that row to free it.`] } : {}),
    };
  }

  async releaseRig(rigId: RigId, opts?: { delete?: boolean }): Promise<ReleaseRigResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: `Rig '${rigId}' not found.` };
    }

    const rows = this.db.prepare(`
      SELECT
        n.id AS node_id,
        n.logical_id,
        s.id AS session_id,
        s.session_name,
        s.origin AS session_origin
      FROM nodes n
      LEFT JOIN sessions s ON s.id = (
        SELECT s2.id
        FROM sessions s2
        WHERE s2.node_id = n.id
        ORDER BY s2.created_at DESC, s2.id DESC
        LIMIT 1
      )
      WHERE n.rig_id = ?
      ORDER BY n.logical_id
    `).all(rigId) as RigReleaseRow[];

    const launchedLogicalIds = rows
      .filter((row) => row.session_id && row.session_origin === "launched")
      .map((row) => row.logical_id);
    if (launchedLogicalIds.length > 0) {
      return {
        ok: false,
        code: "contains_launched_nodes",
        error: "Rig contains launched nodes and cannot be released safely. Use rig down for OpenRig-launched rigs.",
        launchedLogicalIds,
      };
    }

    const released: Array<{
      nodeId: NodeId;
      logicalId: LogicalId;
      sessionId: string;
      sessionName: SessionName;
    }> = [];
    const failed: Array<{
      nodeId: NodeId;
      logicalId: LogicalId;
      sessionId: string | null;
      sessionName: SessionName | null;
      error: string;
    }> = [];

    for (const row of rows) {
      if (!row.session_id || row.session_origin !== "claimed") continue;
      const result = await this.unclaimSession(row.session_id);
      if (result.ok) {
        released.push({
          nodeId: result.nodeId,
          logicalId: result.logicalId,
          sessionId: result.sessionId,
          sessionName: result.sessionName,
        });
      } else {
        failed.push({
          nodeId: row.node_id,
          logicalId: row.logical_id,
          sessionId: row.session_id,
          sessionName: row.session_name,
          error: result.error,
        });
      }
    }

    let deleted = false;
    let pendingMessageIds: string[] = [];
    let heldMessageIds: string[] = [];
    if (failed.length === 0 && opts?.delete) {
      // OF-211: read what is still open for the rig's seats before the record goes (the same seat names `removeNode` reads, OF-209).
      const seatNames = [...new Set(rows.flatMap((row) => [
        ...(row.session_name ? [row.session_name] : []),
        `${row.logical_id.replace(/\./g, "-")}@${rig.rig.name}`,
      ]))];
      pendingMessageIds = openMessageIdsFor(this.db, seatNames);
      heldMessageIds = heldMessageIdsFor(this.db, seatNames);
      deleteRigRecord({ transitions: rigRecordTransitionsOver(this.rigRecords),
        broadcast: broadcastOver(this.eventBus), ...(this.simulatorLifecycle ? { simulators: this.simulatorLifecycle } : {}) }, rigId);
      deleted = true;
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
  }

  async removeNode(
    rigId: RigId,
    nodeRef: string,
    opts?: { fallbackDestination?: string },
  ): Promise<RemoveNodeResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: `Rig '${rigId}' not found.` };
    }

    const node = this.resolveNodeRef(rigId, nodeRef);
    if (!node) {
      return { ok: false, code: "node_not_found", error: `Node '${nodeRef}' not found in rig '${rigId}'.` };
    }

    const guard = this.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(node.node_id)) return guard.lifecycle([node.node_id], () => this.removeNode(rigId, nodeRef, opts));

    const fallbackDestination = opts?.fallbackDestination;
    if (fallbackDestination !== undefined) {
      const invalidFallback = await this.validateFallbackDestination(fallbackDestination, new Set([node.node_id]));
      if (invalidFallback) return invalidFallback;
    }

    // #174: a session name can be reused by another rig's live seat (for example an archived duplicate
    // of a live rig). When another unarchived node owns the name, that session and the queue work
    // addressed to it are the other seat's: removal neither kills it nor routes its work. Owners in
    // archived rigs don't count, since archiving keeps their stale bindings.
    const sessionOwner = node.latest_session_name
      ? findOtherSessionOwner(this.db, node.latest_session_name, node.node_id, { countReleased: true, ignoreArchived: true })
      : null;
    // OF-66: the node's OLDER live rows (an older occupant that outlived a newer row) are its sessions too, and
    // deleting the node would orphan them in tmux. The rule is the one `rig down` and `rig seat stop` use.
    const olderSessionNames = this.olderSessionNamesToKill(node);
    const activeQitemIds = this.activeQitemIdsForSessionNames([
      ...(node.latest_session_name && !sessionOwner ? [node.latest_session_name] : []),
      ...olderSessionNames,
    ]);
    if (activeQitemIds.length > 0 && fallbackDestination === undefined) {
      return {
        ok: false,
        code: "active_qitems",
        activeQitemIds,
        error: this.activeQitemsError(
          `Node '${node.logical_id}' still has active queue work addressed to '${[...(node.latest_session_name && !sessionOwner ? [node.latest_session_name] : []), ...olderSessionNames].join("', '")}'.`,
          activeQitemIds,
          "removing the node",
        ),
      };
    }

    if (fallbackDestination !== undefined) {
      for (const qitemId of activeQitemIds) {
        this.queueRepo.routeToFallback(qitemId, fallbackDestination, `explicit fallback while removing node ${node.logical_id}`);
      }
    }

    // OF-209: the seat messages still open for this seat. Removal leaves them as they are; the pump holds them for a successor (SeatFate `vacant`).
    const seatNames = [...new Set([
      ...(node.latest_session_name ? [node.latest_session_name] : []),
      `${node.logical_id.replace(/\./g, "-")}@${rig.rig.name}`,
    ])];
    const pendingMessageIds = openMessageIdsFor(this.db, seatNames);
    const heldMessageIds = heldMessageIdsFor(this.db, seatNames);

    const preserveDetachedClaimedSession = node.latest_session_origin === "claimed" && node.latest_session_status === "detached";
    // OF-155 (Jim, 2026-10-28): a live adopted session is not OpenRig's to kill, here as in rig down and rig seat stop.
    const keepLiveAdoptedSession = node.latest_session_origin === "claimed" && isLiveSessionStatus(node.latest_session_status ?? "");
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
          error: `Failed to kill older session '${name}' of node '${node.logical_id}': ${kill.message}${olderDetached.length > 0 ? ` (older sessions ${olderDetached.map((n) => `'${n}'`).join(", ")} were already killed; the seat's current session is untouched; retry to finish removing it)` : ""}`,
          fallbackDestination,
          reroutedQitemIds: activeQitemIds,
        };
      }
      if (!kill || kill.ok) sessionsKilled++;
      olderDetached.push(name);
    }
    if (node.latest_session_name && !keepSession) {
      const kill = await this.tmuxAdapter?.killSession(node.latest_session_name);
      if (kill && !kill.ok && kill.code !== "session_not_found") {
        return {
          ok: false,
          code: "kill_failed",
          // OF-116 R2: older sessions are killed first, so say when the failure leaves them already gone.
          error: `Failed to kill session '${node.latest_session_name}': ${kill.message}${olderDetached.length > 0 ? ` (older sessions ${olderDetached.map((n) => `'${n}'`).join(", ")} were already killed; retry to finish removing the node)` : ""}`,
          fallbackDestination,
          reroutedQitemIds: activeQitemIds,
        };
      }
      sessionsKilled += !kill || kill.ok ? 1 : 0;
    }
    // OF-116 R3: an adopted older row that carries the newest row's name is not "left running" when that newest session
    // was just killed (it is the same tmux session).
    const adoptedOlderNames = (this.db.prepare(
      `SELECT DISTINCT session_name FROM sessions WHERE node_id = ? AND id <> ? AND origin = 'claimed' AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})`,
    ).all(node.node_id, node.latest_session_id ?? "") as Array<{ session_name: SessionName }>).map((r) => r.session_name)
      .filter((name) => keepSession || name !== node.latest_session_name);

    const removedSeats = this.simulatorLifecycle?.seatsForRemoval(rigId, node.node_id) ?? [];
    const persisted: Array<{ type: "session.detached" | "node.removed"; seq: number; createdAt: string }> = [];
    const persistedOlder: Array<{ name: string; seq: number; createdAt: string }> = [];
    let rosterEvent: ReturnType<EventBus["persistWithinTransaction"]> | null = null;
    const tx = this.db.transaction(() => {
      if (node.latest_session_name && !keepSession) {
        const detached = this.eventBus.persistWithinTransaction({
          type: "session.detached",
          rigId,
          nodeId: node.node_id,
          sessionName: node.latest_session_name,
        });
        persisted.push({ type: "session.detached", seq: detached.seq, createdAt: detached.createdAt });
      }
      for (const name of olderDetached) {
        const detached = this.eventBus.persistWithinTransaction({
          type: "session.detached", rigId, nodeId: node.node_id, sessionName: name,
        });
        persistedOlder.push({ name, seq: detached.seq, createdAt: detached.createdAt });
      }
      const removed = this.eventBus.persistWithinTransaction({
        type: "node.removed",
        rigId,
        nodeId: node.node_id,
      });
      persisted.push({ type: "node.removed", seq: removed.seq, createdAt: removed.createdAt });
      this.rigRepo.deleteNode(node.node_id);
      rosterEvent = this.eventBus.persistWithinTransaction({
        type: "topology.roster_recorded",
        rigId,
        intendedNodeIds: this.rigRepo.getRig(rigId)?.nodes.map((candidate) => candidate.id) ?? [],
        source: "materialized_topology",
      });
    });
    tx();

    for (const event of persisted) {
      if (event.type === "session.detached" && node.latest_session_name) {
        this.eventBus.notifySubscribers({
          type: "session.detached",
          rigId,
          nodeId: node.node_id,
          sessionName: node.latest_session_name,
          seq: event.seq,
          createdAt: event.createdAt,
        });
      }
      if (event.type === "node.removed") {
        for (const older of persistedOlder) {
          this.eventBus.notifySubscribers({
            type: "session.detached", rigId, nodeId: node.node_id, sessionName: older.name, seq: older.seq, createdAt: older.createdAt,
          });
        }
        this.eventBus.notifySubscribers({
          type: "node.removed",
          rigId,
          nodeId: node.node_id,
          seq: event.seq,
          createdAt: event.createdAt,
        });
      }
    }
    if (rosterEvent) this.eventBus.notifySubscribers(rosterEvent);
    // OF-208: the node row is gone; erase its attributed, shut-down simulators (queued, never throws, never delays this reply).
    void this.simulatorLifecycle?.eraseForRemovedSeats(removedSeats, "seat_removed");

    return {
      ok: true,
      rigId,
      nodeId: node.node_id,
      logicalId: node.logical_id,
      sessionsKilled,
      ...(adoptedOlderNames.length > 0 || keepLiveAdoptedSession ? { warnings: [
        ...(keepLiveAdoptedSession ? [`Session '${node.latest_session_name}' was adopted (origin=claimed), not launched by OpenRig: the node was removed and its tmux session was left running. It is yours to stop: end it yourself if it is no longer wanted.`] : []),
        ...adoptedOlderNames.map((n) => `Older session '${n}' was adopted (origin=claimed), not launched by OpenRig: the node was removed and its tmux session was left running.`),
      ] } : {}),
      ...(sessionOwner ? { sessionKeptFor: `${sessionOwner.logical_id}@${sessionOwner.rig_name}` } : {}),
      ...(fallbackDestination !== undefined ? { fallbackDestination } : {}),
      reroutedQitemIds: activeQitemIds,
      pendingMessageIds,
      heldMessageIds,
    };
  }

  async shrinkPod(
    rigId: RigId,
    podRef: string,
    opts?: { fallbackDestination?: string },
  ): Promise<ShrinkPodResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: `Rig '${rigId}' not found.` };
    }

    const pod = this.resolvePodRef(rigId, podRef);
    if (!pod) {
      return { ok: false, code: "pod_not_found", error: `Pod '${podRef}' not found in rig '${rigId}'.` };
    }

    const nodes = this.db.prepare(`
      SELECT n.id, n.logical_id,
        (SELECT s.session_name FROM sessions s WHERE s.node_id = n.id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS latest_session_name,
        (SELECT s.id FROM sessions s WHERE s.node_id = n.id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS latest_session_id
      FROM nodes n
      WHERE n.rig_id = ? AND n.pod_id = ?
      ORDER BY n.logical_id
    `).all(rigId, pod.id) as Array<{ id: NodeId; logical_id: LogicalId; latest_session_name: SessionName | null; latest_session_id: string | null }>;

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
      nodes.flatMap((node) => [
        ...(node.latest_session_name
          && !findOtherSessionOwner(this.db, node.latest_session_name, node.id, { countReleased: true, ignoreArchived: true, excludeNodeIds: ids })
          ? [node.latest_session_name] : []),
        // OF-66: removing the member also kills its older live sessions, so their work is checked too.
        ...this.olderSessionNamesToKill({ node_id: node.id, latest_session_id: node.latest_session_id, latest_session_name: node.latest_session_name }, ids),
      ]),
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
        this.queueRepo.routeToFallback(qitemId, fallbackDestination, `explicit fallback while shrinking pod ${pod.namespace}`);
      }
    }

    let sessionsKilled = 0;
    const removedLogicalIds: LogicalId[] = [];
    const pendingMessageIds: string[] = [];
    const heldMessageIds: string[] = [];
    const nodeOutcomes: Array<{
      nodeId: NodeId;
      logicalId: LogicalId;
      status: "removed" | "failed";
      sessionsKilled: number;
      sessionKeptFor?: string;
      error?: string;
    }> = [];
    for (const node of nodes) {
      const removed = await this.removeNode(rigId, node.id);
      if (!removed.ok) {
        const error = removed.code === "node_not_found"
          ? `Node '${node.logical_id}' disappeared while shrinking pod '${pod.namespace}'.`
          : removed.error;

        if (removedLogicalIds.length > 0) {
          nodeOutcomes.push({
            nodeId: node.id,
            logicalId: node.logical_id,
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
      });
    }

    let persistedSeq = 0;
    let persistedAt = "";
    const tx = this.db.transaction(() => {
      const event = this.eventBus.persistWithinTransaction({
        type: "pod.deleted",
        rigId,
        podId: pod.id,
      });
      persistedSeq = event.seq;
      persistedAt = event.createdAt;
      this.db.prepare("DELETE FROM pods WHERE id = ?").run(pod.id);
    });
    tx();

    this.eventBus.notifySubscribers({
      type: "pod.deleted",
      rigId,
      podId: pod.id,
      seq: persistedSeq,
      createdAt: persistedAt,
    });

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

  private activeQitemIdsForSessionNames(sessionNames: string[]): QitemId[] {
    const uniqueSessionNames = [...new Set(sessionNames)];
    if (uniqueSessionNames.length === 0) return [];
    const placeholders = uniqueSessionNames.map(() => "?").join(", ");
    return (this.db.prepare(`
      SELECT qitem_id
      FROM queue_items
      WHERE destination_session IN (${placeholders})
        AND state IN ('pending', 'in-progress', 'blocked')
      ORDER BY qitem_id
    `).all(...uniqueSessionNames) as Array<{ qitem_id: QitemId }>).map((row) => row.qitem_id);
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
    const latest = findLatestSessionNameMatch(this.db, fallbackDestination);
    const row = latest ? this.db.prepare(`
      SELECT s.node_id, n.logical_id, s.status
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ?
    `).get(latest.id) as { node_id: NodeId; logical_id: LogicalId; status: string } | undefined : undefined;

    if (!row || row.status !== "running") {
      return {
        ok: false,
        code: "fallback_not_running",
        error: `Fallback destination '${fallbackDestination}' is not a currently running seat. No queue or topology changes were made.`,
      };
    }
    if (targetNodeIds.has(row.node_id)) {
      return {
        ok: false,
        code: "fallback_in_target",
        error: `Fallback destination '${fallbackDestination}' belongs to '${row.logical_id}', which is part of the removal target. No queue or topology changes were made.`,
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
  private olderSessionNamesToKill(node: { node_id: NodeId; latest_session_id: string | null; latest_session_name: SessionName | null }, excludeNodeIds: readonly string[] = []): string[] {
    if (!node.latest_session_id) return [];
    const rows = this.db.prepare(
      `SELECT session_name, origin FROM sessions WHERE node_id = ? AND id <> ? AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) ORDER BY created_at, id`,
    ).all(node.node_id, node.latest_session_id) as Array<{ session_name: SessionName; origin: string | null }>;
    // OF-116 N3: a launched row that carries the name of one of the node's adopted rows is not a second session: the name
    // is the person's, so it is not killed through the launched row either.
    const adoptedNames = new Set(rows.filter((row) => row.origin === "claimed").map((row) => row.session_name));
    const names: string[] = [];
    for (const row of rows) {
      if (row.origin === "claimed" || adoptedNames.has(row.session_name) || row.session_name === node.latest_session_name || names.includes(row.session_name)) continue;
      if (findOtherSessionOwner(this.db, row.session_name, node.node_id, { countReleased: true, ignoreArchived: true, excludeNodeIds }) !== null) continue;
      names.push(row.session_name);
    }
    return names;
  }

  private resolveNodeRef(rigId: RigId, nodeRef: string): NodeLifecycleRow | null {
    const exactId = this.db.prepare(`
      SELECT n.id AS node_id, n.rig_id, n.logical_id, n.pod_id, b.tmux_session,
        s.id AS latest_session_id,
        s.session_name AS latest_session_name,
        s.status AS latest_session_status,
        s.origin AS latest_session_origin
      FROM nodes n
      LEFT JOIN bindings b ON b.node_id = n.id
      LEFT JOIN sessions s ON s.id = (
        SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1
      )
      WHERE n.rig_id = ? AND n.id = ?
      LIMIT 1
    `).get(rigId, nodeRef) as NodeLifecycleRow | undefined;
    if (exactId) return exactId;

    const byLogicalId = this.db.prepare(`
      SELECT n.id AS node_id, n.rig_id, n.logical_id, n.pod_id, b.tmux_session,
        s.id AS latest_session_id,
        s.session_name AS latest_session_name,
        s.status AS latest_session_status,
        s.origin AS latest_session_origin
      FROM nodes n
      LEFT JOIN bindings b ON b.node_id = n.id
      LEFT JOIN sessions s ON s.id = (
        SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1
      )
      WHERE n.rig_id = ? AND n.logical_id = ?
      LIMIT 1
    `).get(rigId, nodeRef) as NodeLifecycleRow | undefined;
    return byLogicalId ?? null;
  }

  private resolvePodRef(rigId: RigId, podRef: string): { id: string; namespace: string } | null {
    const exactId = this.db.prepare(`
      SELECT id, namespace
      FROM pods
      WHERE rig_id = ? AND id = ?
      LIMIT 1
    `).get(rigId, podRef) as { id: string; namespace: string } | undefined;
    if (exactId) return exactId;

    const byNamespace = this.db.prepare(`
      SELECT id, namespace
      FROM pods
      WHERE rig_id = ? AND namespace = ?
      LIMIT 1
    `).get(rigId, podRef) as { id: string; namespace: string } | undefined;
    return byNamespace ?? null;
  }
}
