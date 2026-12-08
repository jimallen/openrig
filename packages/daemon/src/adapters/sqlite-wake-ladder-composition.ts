import type Database from "better-sqlite3";
import type { ArbitratedSeatState } from "../domain/activity-taxonomy.js";
import type { AgentActivity } from "../domain/agent-activity.js";
import type { NodeId } from "../domain/node-id.js";
import type { QitemId } from "../domain/qitem-id.js";
import type { QueueItem } from "../domain/queue-repository.js";
import type { QueueItems } from "../domain/queue-items.js";
import { classifyDestinationNodeViaDirectory, isPriorNodeDestination } from "../domain/queue/queue-destination-node.js";
import type { WaitingRecoveryOwner, WaitingView } from "../domain/queue/queue-waiting.js";
import {
  makePromptStateReader,
  queueRecoveryOwnsWake,
  readWakeLadderBackstop,
  runWakeLadderTick,
  type WakeLadderBackstopItems,
  type WakeLadderDeps,
  type WakeLadderHistory,
  type WakeLadderRecoveryItems,
  type WakeLadderStorage,
  type WakeLadderTickResult,
  type WakeLadderTransitionHistory,
} from "../domain/queue-wake-ladder.js";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "../domain/user-settings/settings-store.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { DbSeatDirectory } from "./sqlite-seat-directory-repository.js";

export function sqliteNodeHandoverAt(db: Database.Database): (nodeId: NodeId) => string | null {
  return (nodeId) => {
    const row = db
      .prepare<[NodeId], { handoverAt: string | null }>("SELECT handover_at AS handoverAt FROM nodes WHERE id = ? LIMIT 1")
      .get(nodeId);
    return row?.handoverAt ?? null;
  };
}

export function sqliteNodeRuntimeOf(db: Database.Database): (nodeId: NodeId) => string | null {
  return (nodeId) => {
    const row = db
      .prepare<[NodeId], { runtime: string | null }>("SELECT runtime FROM nodes WHERE id = ?")
      .get(nodeId);
    return row?.runtime ?? null;
  };
}

export function createSqliteWakeLadderStorage(db: Database.Database): WakeLadderStorage {
  const handoverAt = sqliteNodeHandoverAt(db);
  return {
    handoverAt,
    appendEscalationMembers(update, collaborators): void {
      db.transaction(() => {
        collaborators.itemWrites.replaceWakeAggregateTags(update.qitemId, [...update.nextTags]);
        collaborators.transitionLog.append({
          qitemId: update.qitemId,
          state: update.state,
          actorSession: update.actorSession,
          transitionNote: update.transitionNote,
          closureTarget: update.includeRetainedClaimBlocker
            ? collaborators.retainedClaimBlocker(update.qitemId)
            : undefined,
        });
      })();
    },
  };
}

export function composeQueueRecoveryOwnsWake(
  db: Database.Database,
  transitions: WakeLadderTransitionHistory,
  items: WakeLadderRecoveryItems,
  row: QueueItem | null,
): boolean {
  if (!sqliteConnectionOf(items).sharesConnectionWith(db)) throw new Error("Queue recovery items must share the wake ladder database connection");
  return queueRecoveryOwnsWake(transitions, items, row);
}

export function composeReadWakeLadderBackstop(
  db: Database.Database,
  transitions: WakeLadderHistory,
  items: WakeLadderBackstopItems & Partial<Pick<QueueItems, "destinationTargetsByIds">>,
  recoveryOwner: WaitingRecoveryOwner,
  sessionNames: SessionNameLookup,
  qitemId: QitemId,
  settings: SettingsReader = DEFAULT_SETTINGS,
  wakeSuspendOverride?: string,
): WaitingView["nextBackstop"] | null {
  if (!sqliteConnectionOf(items).sharesConnectionWith(db)) throw new Error("Queue recovery items must share the wake ladder database connection");
  if (!sqliteConnectionOf(sessionNames).sharesConnectionWith(db)) throw new Error("Queue recovery session names must share the wake ladder database connection");
  if (!sqliteConnectionOf(recoveryOwner).sharesConnectionWith(db)) throw new Error("Queue recovery owner must share the wake ladder database connection");
  const seatDirectory = new DbSeatDirectory(db, { nodeOfGeneration: () => null });
  const isPriorNode = (id: QitemId, dest: string): boolean => {
    const target = items.destinationTargetsByIds?.([id]).get(id);
    if (!target || target.kind === "unrecorded") return false;
    return isPriorNodeDestination(classifyDestinationNodeViaDirectory(seatDirectory, dest, target));
  };
  return readWakeLadderBackstop(
    sqliteNodeHandoverAt(db),
    transitions,
    items,
    recoveryOwner,
    sessionNames,
    qitemId,
    settings,
    wakeSuspendOverride,
    isPriorNode,
  );
}

export type SqliteWakeLadderDeps = Omit<WakeLadderDeps, "storage"> & {
  db: Database.Database;
};

export async function composeRunWakeLadderTick(deps: SqliteWakeLadderDeps): Promise<WakeLadderTickResult> {
  const log = deps.log ?? ((line: string) => console.error(line));
  try {
    if (!sqliteConnectionOf(deps.queueRepo.itemReads).sharesConnectionWith(deps.db)) {
      throw new Error("Wake ladder: Queue items must share the ladder database connection");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[wake-ladder] TICK FAILED (skipping this tick loudly): ${message}`);
    deps.status?.record("failed", { error: message });
    return { outcome: "failed", actions: [], error: message };
  }
  const { db, ...rest } = deps;
  return runWakeLadderTick({
    ...rest,
    settings: deps.settings,
    storage: createSqliteWakeLadderStorage(db),
  });
}

export function composePromptStateReader(deps: {
  db: Database.Database;
  sessionNames: SessionNameLookup;
  getSeatState?: (nodeId: NodeId) => Pick<ArbitratedSeatState, "activity" | "needsInput" | "needsInputEvidence"> | null | undefined;
  getLatestHook?: (sessionName: string) => AgentActivity | null | undefined;
}): (destination: string, refusedAt: string) => "blocked" | "clear" | "unknown" {
  if (!sqliteConnectionOf(deps.sessionNames).sharesConnectionWith(deps.db)) throw new Error("Prompt state session names must share the database connection");
  return makePromptStateReader({
    nodeRuntime: sqliteNodeRuntimeOf(deps.db),
    sessionNames: deps.sessionNames,
    getSeatState: deps.getSeatState,
    getLatestHook: deps.getLatestHook,
  });
}
