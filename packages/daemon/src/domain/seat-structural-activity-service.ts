import type { Clock } from "./time-values.js";
import { classifyPaneActivity, detectBackgroundJobs, recheckClaudeDraft, type BackgroundJobs, type PaneActivityClassification } from "./session-transport.js";
import type { RuntimePaneComposerParsers } from "./runtime-adapter.js";
import { detectCodexLimitBanner, type CodexLimitBanner } from "./provider/ports.js";
import { type PaneCapture, type SeatTerminalSurface, snapshotLacks } from "./seat-terminal.js";
import type { SessionName } from "./session-name.js";
import { runTimerTask } from "./timer-edge.js";

export interface RunningTmuxSeat {
  sessionName: SessionName;
  runtime: string | null;
}

export type RunningTmuxSeatLister = () => RunningTmuxSeat[];

/** A cached STRUCTURAL pane observation: the classifyPaneActivity verdict plus WHEN the pane was read
 *  as motion. observedAt is a LIVENESS timestamp (last time we saw the pane), NOT a hook-arrival age —
 *  that distinction is the whole point of constraint 2 (a real counter is not a real liveness verdict). */
export interface StructuralObservation {
  state: PaneActivityClassification["state"];
  reason: string;
  evidence: string | null;
  observedAt: string;
  /** Background work (shells, monitors, Codex background terminals) the pane shows after the turn.
   *  Orthogonal to `state`: a seat can read agent_idle with jobs still running. */
  backgroundJobs?: BackgroundJobs | null;
}

export const DEFAULT_STRUCTURAL_POLL_INTERVAL_MS = 1000;
// A cached observation is authoritative only while CURRENT. Past this window with no fresh capture — a
// tmux/capture outage, a stalled poller, or a same-name occupant transition — the READ refuses it and
// evicts it, so a stale positive verdict can never masquerade as liveness (MUST-FIX 1). 5× the poll
// tolerates a few missed ticks; a persistently failing/stuck poller ages the row out and the ACTIVITY
// projection falls back to the honest hook/unknown state.
export const DEFAULT_STRUCTURAL_STALE_MS = 5000;
/** How old a shared window snapshot the structural sweep accepts (OF-176): the activity sweep's read of the same tick. */
export const STRUCTURAL_SNAPSHOT_MAX_AGE_MS = 500;

/**
 * 5b82324b — the STRUCTURAL activity cache. Sibling of SeatActivityService (which reads ONLY the tmux
 * window_activity TIMESTAMP and is deliberately text-blind): this service captures pane TEXT once per
 * running tmux seat per tick and classifies it STRUCTURALLY via classifyPaneActivity (spinner shapes,
 * `esc to interrupt`, idle-prompt / status-bar signatures — never a verb allowlist, so a "Drizzling"-
 * style spinner reads as motion instead of a false park). The cache is READ (capture-FREE) by
 * attachAgentActivity so the `rig ps` ACTIVITY column reflects real pane motion for hook-less / stale-
 * hook / turn-boundary seats WITHOUT reintroducing the per-request capture storm the healthz-wedge
 * cheap-default removed. Two safety rules make the BACKGROUND path itself safe:
 *   (MF1) a read refuses a stale observation and a failed capture invalidates the prior row — a stale
 *         positive verdict never survives a capture outage or a same-name occupant transition; and
 *   (MF2) sweeps are SINGLE-FLIGHT and HELD until the real captures settle — a slow/stuck tmux can
 *         never accumulate overlapping whole-fleet captures (only one sweep's captures are ever in
 *         flight). We deliberately do NOT time-out a capture to release the guard: execCommand has no
 *         AbortSignal, so a wrapper timeout would release single-flight while the child process lives,
 *         letting a later sweep spawn MORE children — the storm at the process level. A permanently
 *         stuck tmux therefore degrades to "no structural signal" (honest, via MF1 age-expiry), never
 *         a storm. A kill-backed capture primitive (bounded abort) is a tmux-adapter follow-on.
 */
export class SeatStructuralActivityService {
  private readonly tmuxAdapter: Pick<SeatTerminalSurface, "capturePaneContent"> & Partial<Pick<SeatTerminalSurface, "capturePanesContent" | "readSessionWindowSnapshot" | "captureStyledComposer">>;
  private readonly clock: Clock;
  private readonly captureLines: number;
  private readonly staleAfterMs: number;
  private composerParsers: RuntimePaneComposerParsers | undefined;
  private readonly latestBySession: Map<string, StructuralObservation> = new Map();
  /** For the idle skip (OF-176), per cached observation: when its capture was ISSUED (epoch ms; the pane was read no
   *  earlier, so output after this instant cannot be older than it), and which window/pane `=<session>:` resolved to. */
  private readonly capturedAtBySession: Map<string, { issuedAt: number; target: string | undefined }> = new Map();
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false; // single-flight guard: one whole-fleet sweep at a time (MUST-FIX 2)
  private bannerEmitter:
    | ((sessionName: SessionName, banner: CodexLimitBanner | null, observedAt: Date) => void)
    | null = null;

  constructor(
    tmuxAdapter: Pick<SeatTerminalSurface, "capturePaneContent"> & Partial<Pick<SeatTerminalSurface, "capturePanesContent" | "readSessionWindowSnapshot" | "captureStyledComposer">>,
    clock: Clock,
    captureLines: number = 20,
    staleAfterMs: number = DEFAULT_STRUCTURAL_STALE_MS,
    composerParsers?: RuntimePaneComposerParsers,
  ) {
    this.tmuxAdapter = tmuxAdapter;
    this.clock = clock;
    this.captureLines = captureLines;
    this.staleAfterMs = staleAfterMs;
    this.composerParsers = composerParsers;
  }

  /** Attach runtime-dispatched pane composer parsers once the composition root assembles runtimeAdapterMap. */
  attachPaneComposerParsers(parsers: RuntimePaneComposerParsers): void {
    this.composerParsers = parsers;
  }

  /** Runtime-dispatched pane composer parsers wired at composition (read by route activity enrichment). */
  get paneComposerParsers(): RuntimePaneComposerParsers | undefined {
    return this.composerParsers;
  }

  /**
   * Attach the Codex limit-banner emitter (#763). Kept as late attachment
   * (rather than a constructor dep) so construction order with the activity
   * store is untouched: startup attaches it once the store exists.
   */
  attachCodexLimitBanner(
    emitter: (sessionName: SessionName, banner: CodexLimitBanner | null, observedAt: Date) => void,
  ): void {
    this.bannerEmitter = emitter;
  }

  /** The cached structural observation — ONLY while current (capture-FREE read). Returns null AND evicts
   *  once the observation is older than the freshness window, so a stalled/failed poller never leaves a
   *  stale positive verdict authoritative over an honest stale hook (MUST-FIX 1). */
  getStructuralActivity(sessionName: SessionName): StructuralObservation | null {
    const obs = this.latestBySession.get(sessionName);
    if (!obs) return null;
    if (new Date(this.clock.now()).getTime() - Date.parse(obs.observedAt) >= this.staleAfterMs) {
      this.latestBySession.delete(sessionName);
      return null;
    }
    return obs;
  }

  /** Capture + structurally classify one seat's pane, caching the observation keyed by session name. A
   *  null or failed capture INVALIDATES the prior row (never leaves a stale positive verdict) and
   *  returns null (MUST-FIX 1). `prefetched` (#308) is the sweep's batched capture: a session it holds (null = gone or
   *  empty) is used as is; one it lacks is captured here, per seat. */
  async pollSeat(
    sessionName: SessionName, prefetched?: Map<string, PaneCapture> | null, runtime?: string | null,
    issued?: { at: Date; target: string | undefined },
  ): Promise<StructuralObservation | null> {
    let content: string | null;
    let observedAt: Date | null = null;
    // The instant before any read of this seat's pane is issued (the sweep's, or this per-seat read's).
    const issuedAt = issued?.at ?? new Date(this.clock.now());
    const prefetchedCapture = prefetched?.get(sessionName);
    if (prefetchedCapture !== undefined) {
      content = prefetchedCapture.text;
      observedAt = prefetchedCapture.capturedAt; // the capture's own time, never the end of the sweep (#309 review)
    } else {
      try {
        content = await this.tmuxAdapter.capturePaneContent(sessionName, this.captureLines);
      } catch {
        this.latestBySession.delete(sessionName);
        return null;
      }
    }
    if (content === null) {
      this.latestBySession.delete(sessionName);
      return null;
    }
    const options = { runtime, ...(this.composerParsers ? { paneComposerParsers: this.composerParsers } : {}) };
    const initial = classifyPaneActivity(content, options);
    const captureStyled = this.tmuxAdapter.captureStyledComposer?.bind(this.tmuxAdapter);
    const c = captureStyled
      ? (await recheckClaudeDraft(content, initial, options, () => captureStyled(sessionName))).classification
      : initial;
    const at = observedAt ?? new Date(this.clock.now());
    this.capturedAtBySession.set(sessionName, { issuedAt: issuedAt.getTime(), target: issued?.target });
    const obs: StructuralObservation = {
      state: c.state,
      reason: c.reason,
      evidence: c.evidence,
      observedAt: at.toISOString(),
      backgroundJobs: detectBackgroundJobs(content),
    };
    this.latestBySession.set(sessionName, obs);
    // #763: a Codex usage-limit banner is invisible to the hook vocabulary,
    // so the reactive tap never fires for it. Report what the seat shows, on
    // transition only (the recorder skips an already-reported banner). A poll
    // ends the episode only with positive structural evidence and no banner.
    // Null/failed, blank and unrecognized captures cannot establish recovery.
    if (runtime === "codex" && this.bannerEmitter) {
      const banner = detectCodexLimitBanner(content);
      if (banner || (content.trim().length > 0 && c.state !== "unknown")) {
        this.bannerEmitter(sessionName, banner, at);
      }
    }
    return obs;
  }

  /** Refresh every running tmux-bound seat once. SINGLE-FLIGHT and HELD until the captures settle: a new
   *  sweep never starts while one is in flight (MUST-FIX 2), so a slow/stuck tmux can never accumulate
   *  overlapping whole-fleet captures — at most one sweep's worth (N seats) is ever in flight. */
  async pollAllRunningTmuxSeats(listSeats: RunningTmuxSeatLister): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const rows = listSeats();
      const live: Set<string> = new Set(rows.map((r) => r.sessionName));
      const runtimeBySession = new Map(rows.map((r) => [r.sessionName, r.runtime] as const));
      for (const s of Array.from(this.latestBySession.keys())) {
        if (!live.has(s)) this.latestBySession.delete(s); // release memory + never serve a stale read
      }
      for (const s of Array.from(this.capturedAtBySession.keys())) {
        if (!this.latestBySession.has(s)) this.capturedAtBySession.delete(s);
      }
      // OF-176: a seat whose window shows no output since its pane text was last captured keeps that capture's
      // observation, re-observed now (its text has not changed: tmux bumps #{window_activity} on any pane output), so
      // an idle fleet costs no capture at all. The window listing is the poll loops' shared snapshot. The stamp has
      // one-second resolution, so output in the capture's own second still captures again.
      const snapshot = typeof this.tmuxAdapter.readSessionWindowSnapshot === "function"
        ? await this.tmuxAdapter.readSessionWindowSnapshot(STRUCTURAL_SNAPSHOT_MAX_AGE_MS).catch(() => null)
        : null;
      const reobservedAt = new Date(this.clock.now()).toISOString();
      const due = rows.filter((r) => {
        // A session the snapshot does not name does not exist on the server: no signal, and no capture that can only
        // fail (its chunk's chain with it, then a retry without it).
        if (snapshotLacks(snapshot, r.sessionName)) {
          this.latestBySession.delete(r.sessionName);
          return false;
        }
        const previous = this.latestBySession.get(r.sessionName);
        const captured = this.capturedAtBySession.get(r.sessionName);
        const activity = snapshot?.activity.get(r.sessionName);
        const target = snapshot?.targets.get(r.sessionName);
        if (!previous || captured === undefined || activity === undefined) return true;
        // Another window or pane is what the capture would read now (a select-window or select-pane writes no output).
        if (target === undefined || captured.target !== target) return true;
        if (activity >= Math.floor(captured.issuedAt / 1000)) return true;
        this.latestBySession.set(r.sessionName, { ...previous, observedAt: reobservedAt });
        return false;
      });
      // #308: one batched capture for the whole fleet (a few tmux calls) instead of a fork per seat; anything the batch
      // didn't cover (no listing, a failed chunk) is read per seat inside pollSeat, as before. The skip above compares
      // with the instant the capture is ISSUED: the capture's own time is stamped when tmux returns, which can fall a
      // second later than the pane read, and output in between would then be skipped for good (OF-176 review F1).
      const issuedAt = new Date(this.clock.now());
      const prefetched = this.tmuxAdapter.capturePanesContent && due.length > 0
        ? await this.tmuxAdapter.capturePanesContent(due.map((r) => r.sessionName), this.captureLines, () => new Date(this.clock.now())).catch(() => null)
        : null;
      await Promise.all(due.map(async (r) => {
        try {
          await this.pollSeat(r.sessionName, prefetched, runtimeBySession.get(r.sessionName) ?? null,
            { at: issuedAt, target: snapshot?.targets.get(r.sessionName) });
        } catch { /* isolate: one seat's failure never crashes the sweep */ }
      }));
    } finally {
      this.sweeping = false;
    }
  }

  start(listSeats: RunningTmuxSeatLister, intervalMs: number = DEFAULT_STRUCTURAL_POLL_INTERVAL_MS): void {
    if (this.timer) return; // idempotent
    this.timer = setInterval(() => { runTimerTask("seat-structural-activity", () => this.pollAllRunningTmuxSeats(listSeats)); }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
