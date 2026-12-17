// workspaces-l6g3: a restore that leaves a seat failed, awaiting a decision or parked on a prompt says so to the rig's Chief of Staff and to the operator,
// not only in the `rig up` output the person who started it may never read (stu, 2026-11-25: exec.cos@eztrack failed to resume, `rig-here` dropped the
// line, nobody was told for hours). The judgement is this pure core; the daemon files what it decides as queue items from `daemon@kernel`, the OF-286
// notice path again (idle-seat-alert-notice.ts), with deterministic ids so a repeat of the same restore files nothing twice.
import type { RestoreNodeResult, RestoreResult } from "./restore-result.js";
import { NON_RUNNING_LAUNCH_STATUSES } from "./launch-status.js";
import { rigChiefOfStaff, type RigTopologyFacts } from "./rig-chief-of-staff.js";
import type { QueueCreateInput } from "./queue-repository.js";
import type { RigId } from "./rig-id.js";
import { qitemId as mintQitemId } from "./qitem-id.js";

export const RESTORE_HELD_SEAT_SOURCE = "daemon@kernel";

export interface RestoreHeldSeatNotice {
  /** Stable per restore ATTEMPT (the restore.started event seq): one attempt delivered twice is one item; a later attempt of the same snapshot is a new one. */
  itemId: string;
  summary: string;
  body: string;
  tags: string[];
  /** The held seats the notice names, as `logicalId`. */
  seats: string[];
}

function lineFor(node: RestoreNodeResult): string {
  const why = node.error ? node.error.replace(/\s+/g, " ").trim().slice(0, 600) : "no detail recorded";
  return `- ${node.logicalId}: ${node.status}: ${why}`;
}

/** The notice for a finished restore, or null when no seat was held (every seat is running). Pure. */
export function restoreHeldSeatNotice(rigName: string, snapshotId: string, attemptId: number, result: RestoreResult): RestoreHeldSeatNotice | null {
  const held = result.nodes.filter((node) => NON_RUNNING_LAUNCH_STATUSES.has(node.status));
  if (held.length === 0) return null;
  const seats = held.map((node) => node.logicalId as string);
  return {
    itemId: `restore-held-${snapshotId}-a${String(attemptId)}`,
    summary: `restore of ${rigName} left ${String(held.length)} seat${held.length === 1 ? "" : "s"} not running: ${seats.join(", ")}`,
    body: [
      `The restore of rig ${rigName} (snapshot ${snapshotId}, attempt ${String(attemptId)}) finished ${result.rigResult}. ${String(held.length)} of ${String(result.nodes.length)} seat${result.nodes.length === 1 ? "" : "s"} did not come back:`,
      ...held.map(lineFor),
      "",
      "This notice is filed by the daemon because a restore's own output can be dropped by the tool that started it.",
    ].join("\n"),
    tags: ["restore-held-seat", `rig:${rigName}`],
    seats,
  };
}

/** The operator seat of every host's kernel rig: the one that answers the person (`operator.agent`). */
export const RESTORE_HELD_SEAT_OPERATOR = "operator-agent@kernel";

export interface RestoreHeldSeatNotifierDeps {
  topology: RigTopologyFacts;
  queue: { create(input: QueueCreateInput): Promise<unknown>; getById(qitemId: string): unknown };
  rigNameOf(rigId: RigId): string | null;
  log?: (line: string) => void;
}

/** Files the notice for a finished restore to the rig's Chief of Staff and to the operator. Each destination is tried alone, so one that cannot be
 *  reached (no CoS declared, a seat down) never costs the other; a destination that already holds this restore's item is left alone. */
export function restoreHeldSeatNotifier(deps: RestoreHeldSeatNotifierDeps): (rigId: RigId, snapshotId: string, attemptId: number, result: RestoreResult) => Promise<void> {
  const ignoreLog = (): void => undefined;
  const log = deps.log ?? ignoreLog;
  return async (rigId, snapshotId, attemptId, result) => {
    const rigName = deps.rigNameOf(rigId) ?? String(rigId);
    const notice = restoreHeldSeatNotice(rigName, snapshotId, attemptId, result);
    if (!notice) return;
    const cos = rigChiefOfStaff(deps.topology, rigId);
    if (!cos.ok) log(`[restore-held-seat] no Chief of Staff for ${rigName} (${cos.reason}); the operator is still told`);
    const destinations: { role: string; session: string }[] = [
      ...(cos.ok ? [{ role: "cos", session: cos.session }] : []),
      { role: "operator", session: RESTORE_HELD_SEAT_OPERATOR },
    ];
    for (const destination of destinations) {
      const qitemId = mintQitemId(`${notice.itemId}-${destination.role}`);
      try {
        if (deps.queue.getById(qitemId) != null) continue;
        await deps.queue.create({ qitemId, sourceSession: RESTORE_HELD_SEAT_SOURCE, destinationSession: destination.session, body: notice.body, summary: notice.summary, tags: notice.tags });
        log(`[restore-held-seat] told ${destination.session} that ${notice.seats.join(", ")} of ${rigName} did not come back`);
      } catch (err) {
        log(`[restore-held-seat] could not tell ${destination.session}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
}
