import { decodeTime } from "ulid";
import type { SeatIdentityVerdict } from "../seat/ports.js";
import { instantOf, type Clock, type Instant } from "../time-values.js";
import type { SeatTerminalSurface } from "../seat-terminal.js";
import type { NodeId } from "../node-id.js";

export type PaneBindingObservation =
  | { ok: true; pane: string }
  | {
      ok: false;
      code: "pane_missing" | "pane_ambiguous" | "tmux_unavailable";
      detail: string;
    };

/** Observe the sole pane of one tmux session without mutating either tmux or DB. */
export async function observeSolePane(
  tmux: Pick<SeatTerminalSurface, "listPanes">,
  sessionName: string,
): Promise<PaneBindingObservation> {
  try {
    const panes = await tmux.listPanes(sessionName);
    const [solePane] = panes;
    if (panes.length === 1 && solePane) return { ok: true, pane: solePane.id };
    if (panes.length === 0) {
      return {
        ok: false,
        code: "pane_missing",
        detail: `tmux session '${sessionName}' has no attachable pane`,
      };
    }
    return {
      ok: false,
      code: "pane_ambiguous",
      detail: `tmux session '${sessionName}' has ${String(panes.length)} panes; the seat pane is ambiguous`,
    };
  } catch (error) {
    return {
      ok: false,
      code: "tmux_unavailable",
      detail: `tmux pane lookup for '${sessionName}' failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Durable named state for a launch/adopt/refresh ingress that cannot resolve a sole pane. */
export function paneObservationVerdict(input: {
  nodeId: NodeId;
  sessionId: string;
  sessionName: string;
  observation: Exclude<PaneBindingObservation, { ok: true }>;
  clock: Clock;
  observedAt?: Instant;
}): SeatIdentityVerdict {
  const { observation } = input;
  return {
    nodeId: input.nodeId,
    verdict: observation.code === "pane_ambiguous"
      ? "mismatch"
      : observation.code === "tmux_unavailable"
        ? "tmux_unavailable"
        : "pane_missing",
    evidenceSource: observation.code === "tmux_unavailable" ? null : "tmux_session",
    reason: observation.code === "pane_ambiguous"
      ? "pane_ambiguous"
      : observation.code === "tmux_unavailable"
        ? "tmux_unavailable"
        : "pane_pid_gone",
    evidence: {
      registeredPane: null,
      observedPid: null,
      observedCommand: null,
      matchedLayer: null,
    },
    sessionName: input.sessionName,
    // This verdict is committed with registration, so it belongs to the new occupant.
    observedAt: input.observedAt ?? instantOf(new Date(Math.max(Date.parse(input.clock.now()), decodeTime(input.sessionId) + 1))),
  };
}
