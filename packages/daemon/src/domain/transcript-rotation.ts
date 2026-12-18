// V1 pre-release CLI/daemon Item 1 — bounded-trail transcript rotation.
//
// Replaces the legacy `tmux pipe-pane` mechanism (infinite-growth file)
// with a periodic `tmux capture-pane -t <session> -p -S -<lines>` shellout
// that atomically overwrites the transcript file. File size stays bounded
// by trailing line count + line-byte ceiling, not by session duration.
//
// Tunables (env: OPENRIG_TRANSCRIPTS_LINES / OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS;
// allowlist keys transcripts.lines / transcripts.poll_interval_seconds):
//   - lines:           number of trailing lines to capture per tick (default 1000)
//   - pollIntervalMs:  millisecond cadence between ticks (default 2000)
//
// SC-29 EXCEPTION #4 declared in pre-release CLI/daemon ACK §5.

import * as path from "node:path";
import { requireLoopYield, type LoopYield } from "./loop-yield.js";
import type { SettingsReader } from "./user-settings/ports.js";
import { requireTranscriptFiles, type TranscriptFiles } from "./transcript-files.js";
import { redactTranscriptContent } from "./transcript-redaction.js";
import { type SeatTerminalSurface, CAPTURE_BATCH } from "./seat-terminal.js";
import type { Clock } from "./time-values.js";
import type { MonotonicClock } from "./monotonic-clock.js";

/**
 * What a rotation needs of a seat host: tmux's adapter, or HcAdapter. Captures are requests, not promises. On hc a terminal that is
 * full-screen, reports the mouse, or whose modes are unknown is read for its SCREEN ONLY (hc-capture.ts): asking an idle full-screen
 * app for history makes the core scroll it with mouse-wheel events, and this rotation asks every seat for `lines` every 2 to 6 s. So
 * on hc a transcript file of such a seat holds the screen as of the last tick, not `lines` of history. The conversation itself is in the
 * runtime's own files (Claude, Codex and Pi write their sessions), and a byte-complete record of what was shown is the attach stream
 * (HcViewer), which this rotation does not read.
 */
export type TranscriptHost = TranscriptReads
  // A host that batches captures also says which targets its batch reads.
  & (Pick<SeatTerminalSurface, "capturePanesContent" | "readsInCaptureBatch"> | { capturePanesContent?: undefined; readsInCaptureBatch?: undefined });

/** What the rotation reads of a host that does not batch captures: one target at a time, and the activity listing if it has one. */
export type TranscriptReads = Pick<SeatTerminalSurface, "capturePaneContent">
  & Partial<Pick<SeatTerminalSurface, "readAllSessionWindowActivity" | "readSessionWindowSnapshot">>;

export interface TranscriptRotationOptions {
  /** Trailing line count to capture each tick. */
  lines: number;
  /** Poll interval in milliseconds. */
  pollIntervalMs: number;
}

export const DEFAULT_TRANSCRIPT_LINES = 1000;
export const DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS = 2000;
// Leave room below the default ingest-health stale window (10s) for timer
// spacing, activity hints and capture work on a busy host. Activity hints are
// advisory: reconciliation still reads the complete bounded trailing buffer.
export const MAX_IDLE_CAPTURE_INTERVAL_MS = 6000;
export const DEFAULT_TRANSCRIPT_STALE_AFTER_MS = 10_000;
export const CAPTURE_RESULT_DEADLINE_MS = 5000;
export const ACTIVITY_HINT_DEADLINE_MS = 1000;

/** A shared live resolver retains a usable policy during partial config writes.
 * Environment overrides keep their existing precedence over file settings. */
export function createTranscriptRotationOptionsResolver(store: SettingsReader, clock: MonotonicClock, reportError?: (error: string | null) => void): () => TranscriptRotationOptions {
  let snapshot: { at: number; options: TranscriptRotationOptions } | undefined;
  return () => {
    if (snapshot && clock.nowMs() - snapshot.at < 1000) return snapshot.options;
    let options = snapshot?.options ?? { lines: DEFAULT_TRANSCRIPT_LINES, pollIntervalMs: DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS };
    try {
      options = {
        lines: store.resolveOne("transcripts.lines").value as number,
        pollIntervalMs: (store.resolveOne("transcripts.poll_interval_seconds").value as number) * 1000,
      };
      reportError?.(null);
    } catch {
      reportError?.("Configuration reload failed; capture is using the last usable settings.");
    }
    snapshot = { at: clock.nowMs(), options };
    return options;
  };
}

let settingsReloadError: string | null = null;
/** One live resolver per settings reader (workspaces-6ul: the reader is the transcript store's, which the daemon gives its real
 *  settings), so every rotator of this daemon shares one read per second. */
let liveResolvers: WeakMap<SettingsReader, () => TranscriptRotationOptions> = new WeakMap();

/** Live environment > file > default settings from `settings`; read at most once per second across all production rotators that share it. */
export function getTranscriptRotationOptionsFromEnv(settings: SettingsReader, clock: MonotonicClock): TranscriptRotationOptions {
  let resolve = liveResolvers.get(settings);
  if (!resolve) {
    resolve = createTranscriptRotationOptionsResolver(settings, clock, (error) => { settingsReloadError = error; });
    liveResolvers.set(settings, resolve);
  }
  return resolve();
}

interface CaptureStats {
  captures: number; failures: number; bytes: number; durationMs: number;
  idle: boolean; intervalMs: number; lines: number; idleCeilingMs: number;
}
const captureStats: Map<string, CaptureStats> = new Map();
interface ActivityListing { activity: Map<string, number>; sessions: Set<string> | null }
let activitySnapshots: WeakMap<TranscriptHost, { at: number; pending: boolean; result: Promise<ActivityListing | null> }> = new WeakMap();

/** The session's window activity, and whether a listing that answered lacks the session (it does not exist on the server). */
async function activityHint(adapter: TranscriptHost, session: string, cadence: number, clock: MonotonicClock): Promise<{ activity: number | undefined; absent: boolean }> {
  const readAll = adapter.readAllSessionWindowActivity?.bind(adapter);
  if (typeof readAll !== "function") return { activity: undefined, absent: false };
  let snapshot = activitySnapshots.get(adapter);
  if (!snapshot || (!snapshot.pending && clock.nowMs() - snapshot.at >= Math.min(cadence, 1000))) {
    const next = { at: clock.nowMs(), pending: true, result: Promise.resolve<ActivityListing | null>(null) };
    // Hints are advisory. A stalled tmux metadata call must not block otherwise
    // functioning pane captures. Keep pending tied to the actual child, rather
    // than the deadline, so timeout fallback never starts an accumulating probe.
    // OF-176: the shared snapshot, so a listing the activity sweep made within the hint's own reuse window costs no fork.
    const request = Promise.resolve().then((): Promise<ActivityListing | null> => (typeof adapter.readSessionWindowSnapshot === "function"
      ? adapter.readSessionWindowSnapshot(Math.min(cadence, 1000)).then((snapshot) => snapshot && { activity: snapshot.activity, sessions: snapshot.sessions })
      : readAll().then((activity) => activity && { activity, sessions: null })))
      .catch(() => null).finally(() => { next.pending = false; });
    next.result = new Promise((resolve) => {
      const deadline = setTimeout(() => { resolve(null); }, ACTIVITY_HINT_DEADLINE_MS);
      deadline.unref();
      void request.then((result) => { clearTimeout(deadline); resolve(result); });
    });
    snapshot = next;
    activitySnapshots.set(adapter, snapshot);
  }
  const listing = await snapshot.result;
  return { activity: listing?.activity.get(session), absent: listing?.sessions != null && listing.sessions.size > 0 && !listing.sessions.has(session) };
}

/** Process-local capture observations across the rotating seats; the interval and line figures are null with no seat. */
export interface TranscriptCaptureStats {
  rotatingSeats: number; idleSeats: number; captures: number; failures: number; capturedBytes: number; captureDurationMs: number;
  activeIntervalMs: number | null; lines: number | null; maxIdleIntervalMs: number | null; settingsReloadError: string | null;
  activityHintDeadlineMs: number; captureResultDeadlineMs: number;
}

/** Process-local capture observations, never provider readiness or per-process CPU. */
export function getTranscriptCaptureStats(): TranscriptCaptureStats {
  const entries = [...captureStats.values()];
  return {
    rotatingSeats: entries.length, idleSeats: entries.filter((s) => s.idle).length,
    captures: entries.reduce((n, s) => n + s.captures, 0),
    failures: entries.reduce((n, s) => n + s.failures, 0),
    capturedBytes: entries.reduce((n, s) => n + s.bytes, 0),
    captureDurationMs: entries.reduce((n, s) => n + s.durationMs, 0),
    activeIntervalMs: entries.length ? entries.reduce((max, s) => Math.max(max, s.intervalMs), 0) : null,
    lines: entries.length ? entries.reduce((max, s) => Math.max(max, s.lines), 0) : null,
    maxIdleIntervalMs: entries.length ? entries.reduce((max, s) => Math.max(max, s.idleCeilingMs), 0) : null,
    settingsReloadError,
    activityHintDeadlineMs: ACTIVITY_HINT_DEADLINE_MS,
    captureResultDeadlineMs: CAPTURE_RESULT_DEADLINE_MS,
  };
}

// Every capture joins soft-wrapped rows (workspaces-o9o.28 review): unjoined, a token wider than the pane lands in the
// transcript file as two fragments, each too short for the redaction policy, and both survive every read that redacts.
// On hc a read is joined already (hc-capture.ts); this is tmux's `-J`.
const JOINED = { joinWrappedLines: true } as const;
// Sessions on one timer step tick together, so the captures due in a tick can share one batched call (#161).
const tickers: Map<number, { timer: NodeJS.Timeout; ticks: Map<string, () => void> }> = new Map();
const activeSteps: Map<string, number> = new Map();
interface CaptureRequest { sessionName: string; isCurrent: () => boolean; loopYield: LoopYield; resolve: (content: string | null) => void }

// Sessions a batch's listing lacked: a seat that exited on its own keeps rotating until teardown. They read per target,
// one fork that fails alone, instead of failing their chunk's chain every round. One that captures again rejoins.
// (OF-176: a session the activity hint's listing lacks no longer reaches a capture at all; see the tick.)
let unlistedSessions: Set<string> = new Set();
let pendingCaptures: Map<TranscriptHost, Map<Clock, Map<number, CaptureRequest[]>>> = new Map();
/** Queue a capture until the microtasks queued now have run. Ticks that share one timer and one activity-hint promise
 *  reach this point in the same microtask round, so their captures share one batch; a later one gets its own. */
function captureSoon(
  adapter: TranscriptHost,
  sessionName: string,
  lines: number,
  isCurrent: () => boolean,
  loopYield: LoopYield,
  clock: Clock,
): Promise<string | null> {
  // A target the host's batch does not read is read per target.
  if (adapter.capturePanesContent === undefined || !adapter.readsInCaptureBatch(sessionName)) {
    return Promise.resolve().then(() => adapter.capturePaneContent(sessionName, lines, JOINED));
  }
  if (unlistedSessions.has(sessionName)) {
    return Promise.resolve().then(() => adapter.capturePaneContent(sessionName, lines, JOINED)).then((content) => {
      if (content !== null) unlistedSessions.delete(sessionName);
      return content;
    });
  }
  return new Promise((resolve) => {
    if (pendingCaptures.size === 0) queueMicrotask(flushCaptures);
    let byClock = pendingCaptures.get(adapter);
    if (!byClock) pendingCaptures.set(adapter, byClock = new Map<Clock, Map<number, CaptureRequest[]>>());
    let byLines = byClock.get(clock);
    if (!byLines) byClock.set(clock, byLines = new Map<number, CaptureRequest[]>());
    let requests = byLines.get(lines);
    if (!requests) byLines.set(lines, requests = []);
    requests.push({ sessionName, isCurrent, loopYield, resolve });
  });
}
function flushCaptures(): void {
  const batches = pendingCaptures;
  pendingCaptures = new Map();
  for (const [adapter, byClock] of batches) {
    for (const [clock, byLines] of byClock) {
      for (const [lines, requests] of byLines) {
        // One batch per chunk, so a stalled chain holds only its own sessions.
        for (let i = 0; i < requests.length; i += CAPTURE_BATCH) void captureBatch(adapter, lines, clock, requests.slice(i, i + CAPTURE_BATCH));
      }
    }
  }
}

/** One chained call, with a listing beside it. A session the batch left out reads per target. */
async function captureBatch(adapter: TranscriptHost, lines: number, clock: Clock, requests: CaptureRequest[]): Promise<void> {
  const perTarget = (r: CaptureRequest) => Promise.resolve().then(() => adapter.capturePaneContent(r.sessionName, lines, JOINED)).then(r.resolve, () => { r.resolve(null); });
  if (requests.length === 1) {
    const only = requests[0];
    if (only) void perTarget(only);
    return;
  }
  const panes = await Promise.resolve().then(() => adapter.capturePanesContent?.(requests.map((r) => r.sessionName), lines, clock, JOINED) ?? null).catch(() => null);
  for (const r of requests) {
    const pane = panes?.get(r.sessionName);
    if (pane) {
      // A stopped or replaced start must not mark the name for its successor.
      if (pane.missing && r.isCurrent()) unlistedSessions.add(r.sessionName);
      r.resolve(pane.text);
      // Each session writes its transcript as it resumes. Yielding to the loop between them keeps a chunk's writes
      // out of one task; a burst of immediates queued at once would still run in one check phase.
      await r.loopYield.yieldToLoop();
    }
    // No listing means tmux is unreachable: each session records a failed capture without a fork each.
    else if (!panes) r.resolve(null);
    else void perTarget(r);
  }
}

// Shared across replacing starts: a stopped capture can still own a child.
// ponytail: bound overlap per session, leaving normal non-overlapping cost unchanged.
const capturingSessions: Set<string> = new Set();

// Liveness decoupled from the file mtime. A COMPLETED HEALTHY tick records a
// timestamp here — on the unchanged-content early return (the file already holds
// the current bytes) or after a successful atomic rename — NOT merely on a
// successful capture: a capture whose required persistence then fails must not
// advertise freshness over stale on-disk bytes. getIngestHealth reads THIS
// (with an mtime fallback). Keyed by sessionName (globally unique: {pod}-{member}@{rig}).
const lastCaptureAtBySession: Map<string, number> = new Map();

// Per-start generation token. stop() and a replacing start() invalidate the
// session's entry, so an in-flight tick that resumes after its async capture
// cannot resurrect liveness (or write the file) for a session that has since
// been stopped or replaced.
let rotationGeneration = 0;
const activeGeneration: Map<string, number> = new Map();

/** Last successful capture time (epoch ms) for a session, or undefined if no
 *  rotation has captured for it in this process. getIngestHealth reads this so
 *  ingest liveness is decoupled from the (write-suppressed) file mtime. */
export function getLastCaptureAt(sessionName: string): number | undefined {
  return lastCaptureAtBySession.get(sessionName);
}

/** Start a per-session capture-pane rotation timer. Idempotent: a
 *  second start for the same session replaces the first timer. The
 *  first tick fires immediately unless an old capture for this session is
 *  still pending; replacement then waits for a scheduled tick after it settles. */
export function startTranscriptRotation(
  files: TranscriptFiles,
  tmuxAdapter: TranscriptHost,
  sessionName: string,
  outputPath: string,
  opts: TranscriptRotationOptions,
  loopYield: LoopYield,
  clock: Clock,
  resolveOptions: (() => TranscriptRotationOptions) | undefined,
  identity: { pid: number; now: () => number }, monotonicClock: MonotonicClock,
): void {
  requireTranscriptFiles(files, "startTranscriptRotation");
  requireLoopYield(loopYield, "startTranscriptRotation");
  stopTranscriptRotation(sessionName);

  const myGeneration = ++rotationGeneration;
  activeGeneration.set(sessionName, myGeneration);
  // True only while THIS start is the current rotation for the session — false
  // once stop() or a replacing start() has run. Guards the async gap so a stale
  // in-flight tick performs no write and records no liveness.
  const isCurrent = (): boolean => activeGeneration.get(sessionName) === myGeneration;
  const timerStepMs = resolveOptions ? Math.min(opts.pollIntervalMs, 1000) : opts.pollIntervalMs;
  // Reserve the worst-case hint, capture result and timer spacing in the
  // default freshness window. Longer configured cadences remain explicit.
  const idleCeiling = () => Math.max(opts.pollIntervalMs, Math.min(MAX_IDLE_CAPTURE_INTERVAL_MS,
    DEFAULT_TRANSCRIPT_STALE_AFTER_MS - ACTIVITY_HINT_DEADLINE_MS - CAPTURE_RESULT_DEADLINE_MS - timerStepMs));
  const stats: CaptureStats = { captures: 0, failures: 0, bytes: 0, durationMs: 0, idle: false, intervalMs: opts.pollIntervalMs, lines: opts.lines, idleCeilingMs: idleCeiling() };
  captureStats.set(sessionName, stats);
  let nextCaptureAt = 0;
  let lastCaptureStartedAt = 0;
  let previousHint: number | undefined;
  let idleIntervalMs = opts.pollIntervalMs;

  const tick = async (): Promise<void> => {
    if (!isCurrent() || capturingSessions.has(sessionName)) return;
    const tickStartedAt = identity.now();
    capturingSessions.add(sessionName);
    let captureStartedAt: number | undefined;
    let captureStillRunning = false;
    let captureTimedOut = false;
    let captureDeadline: NodeJS.Timeout | undefined;
    try {
      const currentOptions = resolveOptions?.() ?? opts;
      if (currentOptions.pollIntervalMs !== opts.pollIntervalMs || currentOptions.lines !== opts.lines) {
        opts = currentOptions;
        idleIntervalMs = opts.pollIntervalMs;
        nextCaptureAt = 0;
        stats.idle = false;
      }
      stats.intervalMs = opts.pollIntervalMs;
      stats.lines = opts.lines;
      stats.idleCeilingMs = idleCeiling();
      const listed = typeof tmuxAdapter.readAllSessionWindowActivity === "function"
        ? await activityHint(tmuxAdapter, sessionName, opts.pollIntervalMs, monotonicClock) : { activity: undefined, absent: false };
      if (!isCurrent()) return;
      // OF-176: a session the listing does not name is gone from the server (a seat that exited on its own keeps rotating
      // until teardown): a failed capture, as its capture would be, without the fork.
      if (listed.absent) {
        stats.failures += 1;
        stats.idle = false;
        nextCaptureAt = tickStartedAt + opts.pollIntervalMs;
        return;
      }
      const hint = listed.activity;
      const activityChanged = hint !== undefined && hint !== previousHint;
      if (activityChanged) {
        idleIntervalMs = opts.pollIntervalMs;
        stats.idle = false;
        nextCaptureAt = Math.min(nextCaptureAt, lastCaptureStartedAt + opts.pollIntervalMs);
      }
      previousHint = hint;
      // Unknown hints never mean idle; keep the configured full-capture cadence.
      if (hint === undefined) {
        stats.idle = false;
        idleIntervalMs = opts.pollIntervalMs;
        nextCaptureAt = Math.min(nextCaptureAt, lastCaptureStartedAt + opts.pollIntervalMs);
      }
      // Due at the nearest shared tick: a session started between ticks keeps its cadence instead of slipping a step.
      if (identity.now() + timerStepMs / 2 < nextCaptureAt) return;
      // Schedule from this tick, not its eventual completion: work inside a
      // fixed-step timer must not shift an active capture past the next tick.
      lastCaptureStartedAt = tickStartedAt;
      captureStartedAt = monotonicClock.nowMs();
      stats.captures += 1;
      captureStillRunning = true;
      const request = captureSoon(tmuxAdapter, sessionName, opts.lines, isCurrent, loopYield, clock)
        .finally(() => {
          captureStillRunning = false;
          // A result deadline never releases ownership of an unfinished child.
          if (captureTimedOut) capturingSessions.delete(sessionName);
        });
      const content = await Promise.race([
        request,
        new Promise<null>((resolve) => {
          captureDeadline = setTimeout(() => { captureTimedOut = true; resolve(null); }, CAPTURE_RESULT_DEADLINE_MS);
          captureDeadline.unref();
        }),
      ]);
      clearTimeout(captureDeadline);
      // Re-check AFTER the async capture: stop()/replacement may have run while we
      // awaited. A dead session (null) is deliberately not recorded either way,
      // so getIngestHealth falls back to a stale mtime for it.
      if (!isCurrent()) return;
      if (content === null) {
        stats.failures += 1;
        stats.idle = false;
        nextCaptureAt = tickStartedAt + opts.pollIntervalMs;
        return;
      }
      stats.bytes += Buffer.byteLength(content, "utf8");

      // Preserve SESSION BOUNDARY lines that the restore orchestrator
      // writes to the transcript file before launch. The capture-pane
      // overwrite would otherwise wipe them on the first tick. The
      // marker is the only structural header the transcript file is
      // expected to carry across rotations; everything else is
      // terminal-scrollback content from capture-pane.
      let header = "";
      let prevContent: string | null = null;
      try {
        if (files.exists(outputPath)) {
          const prev = files.readText(outputPath);
          prevContent = prev;
          // A pane may echo a boundary marker (for example while inspecting a
          // transcript). Retain each structural marker once so repeated captures
          // cannot promote the same scrollback line into an ever-growing header.
          const boundaryLines = [...new Set(prev
            .split("\n")
            .filter((line) => line.startsWith("--- SESSION BOUNDARY:")))];
          if (boundaryLines.length > 0) header = boundaryLines.join("\n") + "\n";
        }
      } catch {
        // Best-effort header read; missing file or read error means no header
        // (and no prevContent, so the guard below cannot suppress a real write).
      }

      // workspaces-7eyg: redact secrets (including seat credentials) before writing bytes to disk,
      // keeping TranscriptStore read-time redaction as defense-in-depth for pre-existing files.
      // Unchanged-content guard: if the transcript file already holds exactly
      // these bytes, skip the temp-write + rename. The 2s-cadence tick otherwise
      // rewrote every transcript file unconditionally, which macOS amplifies
      // through fseventsd into a host CPU/RSS storm across hundreds of seats.
      // `prevContent` is the SAME read used for boundary extraction — no extra I/O.
      const payload = header + redactTranscriptContent(content);
      if (prevContent !== null && prevContent === payload) {
        // The file already holds exactly these bytes (persisted + current), so
        // this IS a completed healthy tick — record liveness, skip the rewrite.
        lastCaptureAtBySession.set(sessionName, identity.now());
        stats.idle = hint !== undefined && !activityChanged;
        idleIntervalMs = stats.idle ? Math.min(idleCeiling(), idleIntervalMs * 2) : opts.pollIntervalMs;
        // Idle work starts after the last healthy completion; the derived
        // ceiling reserves enough time for the following bounded capture.
        nextCaptureAt = (stats.idle ? identity.now() : tickStartedAt) + idleIntervalMs;
        return;
      }

      // A transcript is the seat's conversation: private to its owner whatever the umask (workspaces-o9o.36).
      files.makeFolder(path.dirname(outputPath), 0o700);
      const tmpPath = `${outputPath}.tmp.${String(identity.pid)}`;
      files.write(tmpPath, payload, 0o600);
      files.rename(tmpPath, outputPath);
      // Persistence succeeded — only NOW is the tick healthy, so record liveness.
      // A throw above jumps to the catch and never reaches here, so a failed
      // required write leaves liveness un-advanced and getIngestHealth reads the
      // (correctly stale) file mtime.
      lastCaptureAtBySession.set(sessionName, identity.now());
      stats.idle = false;
      idleIntervalMs = opts.pollIntervalMs;
      nextCaptureAt = tickStartedAt + idleIntervalMs;
    } catch {
      stats.failures += 1;
      stats.idle = false;
      nextCaptureAt = tickStartedAt + opts.pollIntervalMs;
      // Best-effort capture: target session may have died, output path
      // may be unwritable, etc. The next tick retries; failure here
      // does not bubble up to the daemon's launch / lifecycle paths.
    } finally {
      if (captureStartedAt !== undefined) stats.durationMs += monotonicClock.nowMs() - captureStartedAt;
      clearTimeout(captureDeadline);
      if (!captureStillRunning) capturingSessions.delete(sessionName);
    }
  };

  void tick();
  let ticker = tickers.get(timerStepMs);
  if (!ticker) {
    const ticks: Map<string, () => void> = new Map();
    const timer = setInterval(() => { for (const t of ticks.values()) t(); }, timerStepMs);
    // Don't keep the daemon process alive solely on transcript timers.
    if (typeof timer.unref === "function") timer.unref();
    tickers.set(timerStepMs, ticker = { timer, ticks });
  }
  ticker.ticks.set(sessionName, () => void tick());
  activeSteps.set(sessionName, timerStepMs);
}

/** Clear the rotation timer for a session. Safe to call when no timer
 *  is registered. */
export function stopTranscriptRotation(sessionName: string): void {
  const step = activeSteps.get(sessionName);
  activeSteps.delete(sessionName);
  if (step !== undefined) {
    const ticker = tickers.get(step);
    if (ticker) {
      ticker.ticks.delete(sessionName);
      if (ticker.ticks.size === 0) { clearInterval(ticker.timer); tickers.delete(step); }
    }
  }
  // Drop the liveness record: once rotation stops, capture really has stopped,
  // so getIngestHealth should fall back to mtime (which correctly reads stale).
  lastCaptureAtBySession.delete(sessionName);
  // Invalidate the generation so any in-flight tick from this start bails out
  // after its async capture instead of resurrecting liveness / writing.
  activeGeneration.delete(sessionName);
  captureStats.delete(sessionName);
  unlistedSessions.delete(sessionName);
}

/** Test-only: count of active rotators. Production code should not
 *  depend on this. */
export function getActiveRotationCount(): number {
  return activeSteps.size;
}

/** Test-only: clear all active rotators. Production code should not
 *  call this; use stopTranscriptRotation for individual sessions. */
export function clearAllTranscriptRotationsForTest(): void {
  for (const { timer } of tickers.values()) clearInterval(timer);
  tickers.clear();
  activeSteps.clear();
  lastCaptureAtBySession.clear();
  activeGeneration.clear();
  captureStats.clear();
  settingsReloadError = null;
  liveResolvers = new WeakMap();
  activitySnapshots = new WeakMap();
  unlistedSessions = new Set();
}
