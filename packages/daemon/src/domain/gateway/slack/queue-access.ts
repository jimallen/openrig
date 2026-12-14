// S10 — the IN-PROCESS queue port for the gateway subsystem. Successor to the retired CLI
// queue-bridge (which shelled out to `rig queue` from the relay's separate process): in-daemon
// there is no process boundary, so fleet access is a direct QueueRepository read/write. The
// SELECTION SEMANTICS consume the single structured OWNER classification written with the
// queue transition. Tags and destination spellings are not a second alert classifier.
//   - reads are unbounded (the B5 lesson: a default limit silently truncates a large backlog).

import type { QueuePriority, QueueRepository, QueueItem as RepoQueueItem } from "../../queue-repository.js";
import { noHumanRegistry, resolveRegisteredHumanAddress, type HumanFragment } from "../human-registry.js";
import type { HumanQuestion } from "../../human-questions.js";
import { ownerNotificationLevelAtLeast, type OwnerNotificationLevel, type QueueTransition } from "../../queue-transition-log.js";
import type { QitemId } from "../../qitem-id.js";
import { isHumanSeatSessionRef } from "../../session-name.js";

/** The narrow projection the slack path consumes (shape-compatible with the retired bridge's
 *  QueueItem so message construction and tests carry over). */
export interface QueueItem {
  qitemId: QitemId;
  destinationSession?: string | null;
  sourceSession?: string | null;
  tags?: string[] | null;
  state?: string | null;
  tier?: string | null;
  humanIntent?: "decision" | "update" | null | undefined;
  humanDetail?: string | null | undefined;
  replyTo?: QitemId | null;
  humanQuestions?: HumanQuestion[] | null;
  summary?: string | null;
  body?: string | null;
  evidenceRef?: string | null;
  notificationKey?: string | null;
  ownerNotificationKind?: string | null;
  ownerNotificationLevel?: OwnerNotificationLevel | null;
}

export interface AlertFilterOpts {
  minimumLevel?: OwnerNotificationLevel;
}

/** PURE: select active qitems whose transition carries a sufficient OWNER classification. */
export function filterHumanAlerts(items: QueueItem[], opts: AlertFilterOpts): QueueItem[] {
  const active = new Set(["pending", "in-progress", "blocked"]);
  return items.filter((q) => {
    if (q.state && !active.has(q.state)) return false;
    return q.ownerNotificationLevel
      ? ownerNotificationLevelAtLeast(q.ownerNotificationLevel, opts.minimumLevel ?? "NOTICE")
      : false;
  });
}

export interface CreateQitemInput {
  qitemId?: QitemId;
  source: string;
  destination: string;
  summary: string;
  /** Durable source of the inbound fact, including an explicit missing-part marker when necessary. */
  evidenceRef: string;
  body: string;
  priority?: QueuePriority;
  tags?: string[];
  /** #822 — the ask whose OpenRig thread this message, answer, or reaction came from. */
  inReplyTo?: QitemId;
}

/** What the inbound router needs: land a durable qitem, get its id (or throw). */
export interface InboundQueuePort {
  createQitem(input: CreateQitemInput): Promise<QitemId>;
}

/** What the outbound driver needs: the current human-alert set, full items included. */
export interface OutboundQueuePort {
  listHumanAlerts(filter: AlertFilterOpts): Promise<QueueItem[]>;
}

function project(q: RepoQueueItem, transition: QueueTransition, entities: readonly Pick<HumanFragment, "entityId" | "address">[]): QueueItem | null {
  let destinationSession: string | null;
  let sourceSession: string | null;
  if (transition.ownerNotificationKind === "human-decision-resolved") {
    destinationSession = resolveRegisteredHumanAddress(transition.actorSession, entities);
    sourceSession = q.destinationSession;
  } else if (q.state === "blocked") {
    destinationSession = resolveRegisteredHumanAddress(q.blockedOn, entities);
    sourceSession = q.destinationSession;
  } else {
    destinationSession = resolveRegisteredHumanAddress(q.destinationSession, entities);
    sourceSession = q.sourceSession;
  }
  if (!destinationSession) return null;
  return {
    qitemId: q.qitemId,
    destinationSession,
    sourceSession,
    tags: q.tags ?? null,
    state: q.state ?? null,
    tier: q.tier ?? null,
    humanIntent: q.humanIntent,
    humanDetail: q.humanDetail,
    replyTo: q.replyTo ?? null,
    humanQuestions: q.humanQuestions ?? null,
    summary: q.summary ?? null,
    body: q.body ?? null,
    evidenceRef: q.evidenceRef ?? null,
    notificationKey: `${q.qitemId}:${String(transition.transitionId)}`,
    ownerNotificationKind: transition.ownerNotificationKind,
    ownerNotificationLevel: transition.ownerNotificationLevel,
  };
}

/** Slice-11 item 9, carried over verbatim from the retired outbound.ts: on ENABLE, seed all
 *  currently-active human alerts as history/seen WITHOUT posting, so turning the connector on
 *  never replays the backlog. Returns the honest online-status line marking the transition. */
export async function seedBacklogAsHistory(opts: {
  queue: OutboundQueuePort;
  seen: import("./state-store.js").SeenStore;
  filter: AlertFilterOpts;
  /** The durable dispatch buffer, read only to say what the restart will replay: earlier posts that
   *  failed or never finished. An alert whose row has since closed is dropped; the rest post. */
  buffer?: Pick<import("../dispatch-buffer.js").DispatchBuffer, "pending">;
  log?: (msg: string) => void;
}): Promise<{ seeded: number; onlineStatus: string }> {
  const alerts = await opts.queue.listHumanAlerts(opts.filter);
  const already = opts.seen.load();
  const toSeed = alerts.map((a) => a.notificationKey ?? a.qitemId).filter((id) => !already.has(id));
  const seeded = opts.seen.seed(toSeed, "seeded-at-enable");
  const retained = (opts.buffer?.pending() ?? []).filter((d) => d.op === "post_message").length;
  const retainedNote = retained > 0
    ? ` ${String(retained)} earlier undelivered post(s) wait in the replay buffer: an alert whose row has since closed is dropped; the rest post (open rows' alerts, decision-resolved notices, digests).`
    : "";
  const onlineStatus = `slack outbound ENABLED at enable-time: ${String(seeded)} pre-existing alert(s) seeded as history (not reposted); only alerts created after this point will deliver.${retainedNote}`;
  opts.log?.(onlineStatus);
  return { seeded, onlineStatus };
}

/** Build both ports over the daemon's own QueueRepository. In-process: no shell, no transport,
 *  no `-A` scope trap (list() here is repository-wide), no bounded-body N+1 (rows carry bodies). */
export type HumanRegistryLoader = () => {
  ok: boolean;
  entities?: readonly Pick<HumanFragment, "entityId" | "address">[];
};

export function makeQueuePorts(
  queueRepo: QueueRepository,
  opts: { loadHumanRegistry?: HumanRegistryLoader } = {},
): InboundQueuePort & OutboundQueuePort {
  return {
    async createQitem(input: CreateQitemInput): Promise<QitemId> {
      const created = await queueRepo.create({
        qitemId: input.qitemId,
        sourceSession: input.source,
        destinationSession: input.destination,
        body: input.body,
        summary: input.summary,
        ...(isHumanSeatSessionRef(input.destination) ? { evidenceRef: input.evidenceRef } : {}),
        priority: input.priority ?? "routine",
        tags: input.tags ?? ["founder-slack", "inbound"],
        inboundReplyTo: input.inReplyTo ?? null,
      });
      return created.qitemId;
    },
    listHumanAlerts(filter: AlertFilterOpts): Promise<QueueItem[]> {
      try {
        const registry = (opts.loadHumanRegistry ?? noHumanRegistry)();
        if (!registry.ok || !registry.entities) return Promise.resolve([]);
        const entities = registry.entities;
        // Avoid building waiting/recovery views for rows with no unposted owner notification.
        // Keep list(activeOnly)'s selection, ordering and cap; this remains an O(N) ID scan.
        const ids = queueRepo.itemReads.activeIdsNewestFirst(1_000_000);
        const projected = ids.flatMap((qitemId) => {
          const transition = queueRepo.transitionLog.latestOwnerNotificationForQitem(qitemId);
          if (!transition) return [];
          const notificationKey = `${qitemId}:${String(transition.transitionId)}`;
          if (queueRepo.transitionLog.hasOwnerNotificationReceipt(qitemId, notificationKey)) return [];
          const row = queueRepo.getById(qitemId);
          if (!row) return [];
          const item = project(row, transition, entities);
          return item ? [item] : [];
        });
        return Promise.resolve(filterHumanAlerts(projected, filter));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

/** Published Gateway read: the owner notifications not yet posted to the registered humans the loader returns.
 *  A context that needs this list asks for it here instead of assembling the connector's queue ports (43k2.18). */
export function listPendingHumanAlerts(queueRepo: QueueRepository, registry: { loadHumanRegistry: HumanRegistryLoader }, filter: AlertFilterOpts): Promise<QueueItem[]> {
  return makeQueuePorts(queueRepo, { loadHumanRegistry: registry.loadHumanRegistry }).listHumanAlerts(filter);
}
