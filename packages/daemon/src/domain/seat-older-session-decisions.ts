// Decisions for the core seat lifecycle service's older-session stop plan.
import type { RigEvent } from "./rig-event-types.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { OlderSessionEnd } from "./seat/ports.js";

/** One older live row of a seat, as endOlderLiveSessions planned it. */
export interface OlderRowPlan {
  readonly row: { readonly id: string; readonly sessionName: SessionName };
  readonly kill: boolean;
  readonly covered: boolean;
}

/** How a planned older row ended, as the stop reports it. */
export interface OlderRowEnded { sessionId: string; sessionName: SessionName; killed: boolean; staleCleanup: boolean }

/**
 * The outcome of ending a seat's older live rows, decided from the plan and what each kill did, before anything is written. A failed kill leaves
 * its row running (it is still live: not ended, reported). A kill that found no session ended nothing of ours: stale cleanup, like a row the probe
 * found absent. A row really ended (killed, or sharing the stopped latest session's name) is stopped on purpose with its session.stopped event;
 * stale rows exit under one session.cleaned event naming the first.
 */
export function planOlderSessionEnds(input: {
  plan: readonly OlderRowPlan[];
  kills: ReadonlyMap<string, { ok: boolean; message?: string; gone?: boolean }>;
  rigId: RigId; nodeId: NodeId; reason: string; operator: string | null;
}): { ends: OlderSessionEnd[]; cleaned: RigEvent | null; ended: OlderRowEnded[]; failed: Array<{ name: string; message: string | undefined }> } {
  const ends: OlderSessionEnd[] = [];
  const ended: OlderRowEnded[] = [];
  const failed: Array<{ name: string; message: string | undefined }> = [];
  const stale: string[] = [];
  for (const { row, kill, covered } of input.plan) {
    const outcome = input.kills.get(row.id);
    if (kill && outcome && !outcome.ok) {
      failed.push({ name: row.sessionName, message: outcome.message });
      continue;
    }
    const killed = kill && outcome?.gone !== true;
    if (killed || covered) {
      ends.push({ sessionId: row.id, outcome: "stopped", event: {
        type: "session.stopped", rigId: input.rigId, nodeId: input.nodeId,
        sessionName: row.sessionName, reason: input.reason, operator: input.operator,
      } });
      ended.push({ sessionId: row.id, sessionName: row.sessionName, killed, staleCleanup: false });
    } else {
      ends.push({ sessionId: row.id, outcome: "stale" });
      ended.push({ sessionId: row.id, sessionName: row.sessionName, killed: false, staleCleanup: true });
      stale.push(row.sessionName);
    }
  }
  const cleaned: RigEvent | null = stale.length > 0 ? {
    type: "session.cleaned", rigId: input.rigId, nodeId: input.nodeId, sessionName: stale[0] ?? null,
    reason: input.reason, operator: input.operator, actions: { sessionsExited: stale, bindingCleared: false },
  } : null;
  return { ends, cleaned, ended, failed };
}
