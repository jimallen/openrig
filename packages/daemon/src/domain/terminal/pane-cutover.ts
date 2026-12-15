import type { SeatTerminalSurface } from "../seat-terminal.js";

/** The terminal operations an in-place cutover needs: hold the pane, signal its root process, watch it die. */
export type PaneCutoverTmux = Pick<SeatTerminalSurface, "holdPane" | "signalPaneProcess" | "isPaneDead">;

export interface PaneCutoverTiming {
  pollMs: number;
  /** Bounded wait for each phase (TERM, then KILL). */
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}

export type PaneTerminationResult = { ok: true; path: "graceful" | "forced" } | { ok: false; message: string };

/**
 * Terminate the pane's root process IN PLACE so a respawn (without -k) can reuse the pane and keep its
 * scrollback. The pane is held FIRST so it survives dead instead of being destroyed; then a graceful TERM,
 * and a bounded-timeout KILL as the degraded fallback. It leaves the hold on: the caller decides when the
 * pane no longer needs holding. Timing alone proves nothing about what the runtime
 * saved before it exited.
 */
export async function terminatePaneInPlace(
  tmux: PaneCutoverTmux,
  paneId: string,
  timing: PaneCutoverTiming,
  label = "Retiree",
): Promise<PaneTerminationResult> {
  const failures: string[] = [];
  const hold = await tmux.holdPane(paneId);
  if (!hold.ok) failures.push(`pane hold: ${hold.message}`);
  const term = await tmux.signalPaneProcess(paneId, "TERM");
  if (!term.ok) failures.push(`TERM: ${term.message}`);
  if (await waitPaneDead(tmux, paneId, timing)) return { ok: true, path: "graceful" };
  // Graceful window elapsed — force-kill (the pinned degraded path).
  const kill = await tmux.signalPaneProcess(paneId, "KILL");
  if (!kill.ok) failures.push(`KILL: ${kill.message}`);
  if (await waitPaneDead(tmux, paneId, timing)) return { ok: true, path: "forced" };
  const detail = failures.length > 0 ? ` Terminal failures: ${failures.join("; ")}.` : "";
  return { ok: false, message: `${label} in pane "${paneId}" did not exit after graceful TERM + forced KILL.${detail}` };
}

/** Poll `isPaneDead` up to the bounded timeout (count-bounded so injected no-op sleeps stay fast). */
export async function waitPaneDead(tmux: Pick<SeatTerminalSurface, "isPaneDead">, paneId: string, timing: PaneCutoverTiming): Promise<boolean> {
  const maxPolls = Math.max(1, Math.ceil(timing.timeoutMs / timing.pollMs));
  for (let i = 0; i < maxPolls; i++) {
    if (await tmux.isPaneDead(paneId)) return true;
    await timing.sleep(timing.pollMs);
  }
  return tmux.isPaneDead(paneId);
}
