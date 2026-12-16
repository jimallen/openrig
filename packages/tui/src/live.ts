import { PageRead } from "./page-read.js";
import { displayHostUrl } from "@openrig/daemon/host-url-display";
// S19 ROUND-5 (guard NOT-CLEAR at b92c2a58): the refresh OWNER — the one
// component that knows when a hydrate is actually IN FLIGHT and which seat
// produced fresh PANE OUTPUT between refreshes. renderScreen stays pure and
// consumes this state via RenderOptions; main.ts wires it to the terminal.
//
// Event identity (finding 2): the served `terminalActive` derives from tmux
// `#{window_activity}` (SeatActivityService), a timestamp tmux advances ONLY
// when the window receives output. A false→true transition is therefore
// impossible without real new pane output — an honest onset-after-silence
// event with zero false positives. Known substrate limit (flagged to guard):
// the projection serves only the derived boolean, not the raw timestamp, so
// output arriving while a seat is ALREADY active cannot re-trigger; onsets
// after the silence window are the observable events.
import { singleFlight } from "./refresh.js";
import { emptySnapshot } from "./state.js";
import type { FleetSignalKind, FleetSnapshot, LoadState, RowFlash } from "./types.js";

/** one-shot flash window (ms) — matches renderScreen's flashActive window */
export const FLASH_WINDOW_MS = 600;
/** One passive whole-snapshot read per quiet daemon sample window. */
export const QUIET_REFRESH_MS = 30_000;
/** workspaces-di2: a read is shown as current for at most one quiet window plus this margin; past that, unconfirmed, it is
 *  stale (was a fixed 60 s, two windows, so one missed confirmation read as fresh for a whole minute). */
export const STALE_AFTER_MS: number = QUIET_REFRESH_MS + 5_000;
/** workspaces-di2: change signals within this window coalesce into one re-read (one daemon transaction emits several). */
export const SIGNAL_COALESCE_MS = 150;
/** workspaces-di2 + w90 (the CoS's choice A): activity signals come with every hook a working seat posts (each tool's start and
 *  end), so they coalesce over a longer window. Measured at 150 ms, hooks at 10/s kept the view re-reading every 0.2 s (40
 *  requests/s); over 1 s the view re-reads about once a second while any seat works. Other kinds keep the short window. */
export const ACTIVITY_COALESCE_MS = 1_000;

export interface QuietTimerHandle {
  unref?: () => void;
}

export interface LiveRefreshDeps {
  hydrate: (page: PageRead, signal: AbortSignal) => Promise<FleetSnapshot>;
  /** workspaces-fut: the ≋ footer's stream tail, read with every refresh and carried across pages (it is not a page read, so a
   *  page that reads no stream still draws it). Absent: `stream` is whatever the page hydrate served. */
  streamTail?: () => Promise<FleetSnapshot["stream"]>;
  scopeKey?: () => string;
  /** draw callback — invoked when the load lifecycle or data changes, so the
   * in-flight frame is actually DRAWN at start and cleared on settle */
  onFrame: () => void;
  now: () => number;
  /** workspaces-2d1: the daemon address the reads go to, named when it stops answering */
  target?: string;
  /** injected by deterministic tests; production uses the Node timeout */
  setTimeout?: (callback: () => void, delayMs: number) => QuietTimerHandle;
  clearTimeout?: (handle: QuietTimerHandle) => void;
}

export interface LiveRefresh {
  /** run one refresh (single-flight); NEVER rejects — a failed hydrate
   * releases in-flight, keeps the prior snapshot, and the next call retries */
  refresh: () => Promise<void>;
  invalidate: () => Promise<void>;
  /** workspaces-di2: the daemon reports a change. The view is stale at once; one re-read follows within the kind's window
   *  (ACTIVITY_COALESCE_MS for activity, SIGNAL_COALESCE_MS otherwise), covering every signal before it. */
  signal: (kind: FleetSignalKind) => void;
  connectionStatus: (status: NonNullable<LoadState["connection"]>) => void;
  snapshot: () => FleetSnapshot;
  load: () => LoadState;
  flashes: () => RowFlash[];
  /** stop the quiet fallback during TUI shutdown */
  close: () => void;
}

/** walk the snapshot topology and key every agent's served pane-activity
 * boolean by the SAME stable key its explorer row carries */
function paneActivity(snap: FleetSnapshot): Map<string, boolean | null | undefined> {
  const map: Map<string, boolean | null | undefined> = new Map();
  for (const host of snap.hosts)
    for (const rig of host.rigs)
      for (const pod of rig.pods)
        for (const agent of pod.agents)
          map.set(`agent:${host.name}/${rig.name}/${pod.name}/${agent.name}`, agent.paneActive);
  return map;
}

export function createLiveRefresh(deps: LiveRefreshDeps): LiveRefresh {
  let invalidation = 0;
  let lastConfirmedAt: number | null = null;
  let snapshot = emptySnapshot();
  let load: LoadState = { inFlight: false, settled: false };
  // workspaces-2d1: the daemon is not answering. Owned here, not per page, so opening another page keeps the first time it was
  // seen; cleared by the first pass that gets any answer.
  let unreachable: LoadState["unreachable"];
  let flashes: RowFlash[] = [];
  let scope = deps.scopeKey?.() ?? "";
  let generation = 0;
  let controller = new AbortController();
  let page = new PageRead(deps.now, forgetDenied);
  // workspaces-fut: the latest stream tail, shared by every page; null when no tail reader is wired.
  let tail: { items: FleetSnapshot["stream"]; status: "pending" | "read" | "failed"; error?: string } | null =
    deps.streamTail ? { items: [], status: "pending" } : null;
  function withTail(snap: FleetSnapshot): FleetSnapshot {
    if (!tail) return snap;
    const readErrors = tail.error ? [...new Set([...snap.readErrors, tail.error])] : snap.readErrors.filter((e) => !e.startsWith("stream-tail:"));
    return { ...snap, stream: tail.items, streamStatus: tail.status, readErrors };
  }
  // Bounded history local to this client. Returning revalidates the page's own reads.
  const pages: Map<string, { page: PageRead; snapshot: FleetSnapshot; load: LoadState; lastConfirmedAt: number | null }> = new Map();
  function forgetDenied(url: string): void {
    // A denial in one view also invalidates historical views of that same URL.
    // Unrelated pages and successful sibling reads in this page remain intact.
    for (const [key, entry] of pages) if (entry.page.has(url)) pages.delete(key);
  }
  function syncScope(): void {
    const next = deps.scopeKey?.() ?? "";
    if (next === scope) return;
    pages.delete(scope);
    pages.set(scope, { page, snapshot, load: { ...load, inFlight: false }, lastConfirmedAt });
    while (pages.size > 12) {
      const oldest = pages.keys().next();
      if (oldest.done) break;
      pages.delete(oldest.value);
    }
    const prior = pages.get(next);
    const navigator = snapshot;
    scope = next; generation += 1; controller.abort(); controller = new AbortController();
    page = prior?.page ?? new PageRead(deps.now, forgetDenied);
    snapshot = withTail(prior?.snapshot ?? { ...emptySnapshot(), hosts: navigator.hosts, specs: navigator.specs,
      projects: navigator.projects, projectRead: navigator.projectRead, scopes: navigator.scopes,
      terminals: navigator.terminals && { catalog: navigator.terminals.catalog, catalogLoaded: navigator.terminals.catalogLoaded, preview: null } });
    flashes = [];
    lastConfirmedAt = prior?.lastConfirmedAt ?? null;
    load = prior ? { ...prior.load, stale: true, inFlight: false } : { inFlight: false, settled: false };
    // An old transport may take time to unwind. It cannot delay the new page.
    const expected = generation;
    runRefresh = singleFlight(() => expected === generation ? readPage() : Promise.resolve());
  }
  let quietTimer: QuietTimerHandle | null = null;
  let signalTimer: QuietTimerHandle | null = null;
  // workspaces-di2 (verify-qa): whether the latest read failed (an error, or a page read with read errors), so a stale view can
  // say why it is stale.
  let readFailed = false;
  // workspaces-di2 (verify-qa review 2): the invalidation count at the latest change signal, and the one the latest confirmed
  // read started at. A change is outstanding until a read that started after it confirms: through the read in flight too.
  let changeAt = 0;
  let confirmedThrough = 0;
  let signalDue = 0;
  let closed = false;
  const scheduleTimeout = deps.setTimeout ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancelTimeout = deps.clearTimeout ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });

  function clearQuietTimer(): void {
    if (quietTimer === null) return;
    cancelTimeout(quietTimer);
    quietTimer = null;
  }

  function armQuietTimer(): void {
    clearQuietTimer();
    if (closed) return;
    quietTimer = scheduleTimeout(() => {
      quietTimer = null;
      void refresh();
    }, QUIET_REFRESH_MS);
    quietTimer.unref?.();
  }

  /** workspaces-fut: one tail read; never rejects. A failure is said (status and a read error), never filled with old rows. */
  async function readTail(): Promise<void> {
    if (!deps.streamTail) return;
    try {
      const items = await deps.streamTail();
      if (closed) return;
      tail = { items, status: "read" };
    } catch (error) {
      if (closed) return;
      tail = { items: [], status: "failed", error: `stream-tail: ${error instanceof Error ? error.message : "read failed"}` };
    }
    snapshot = withTail(snapshot);
  }

  const readPage = async () => {
    clearQuietTimer();
    syncScope();
    const startedGeneration = generation;
    const activePage = page;
    activePage.begin();
    const startedAtInvalidation = invalidation;
    load.inFlight = true;
    deps.onFrame();
    const tailRead = readTail();
    try {
      const next = await deps.hydrate(activePage, controller.signal);
      await tailRead;
      syncScope();
      if (startedGeneration !== generation || closed) return;
      activePage.end();
      next.readErrors = [...new Set([...next.readErrors, ...activePage.errors])];
      load.retainedAt = activePage.retainedAt;
      const notAnswering = activePage.notAnswering();
      if (notAnswering !== undefined) {
        // The daemon answered nothing: what this pass built is an absence of answers, not an empty fleet. Keep the last tree the
        // TUI knew (stale), name the daemon, and carry this pass's failures for the status line.
        unreachable = { since: unreachable?.since ?? deps.now(), detail: notAnswering, ...(deps.target ? { target: displayHostUrl(deps.target) } : {}) };
        snapshot = withTail({ ...snapshot, readErrors: next.readErrors });
        load.stale = true;
        return;
      }
      unreachable = undefined;
      if (load.settled) {
        // first hydrate is a LOAD, not fresh output — no flash; null (no
        // signal) never flashes either: only a served false→true transition
        const prev = paneActivity(snapshot);
        const now = deps.now();
        flashes = flashes.filter((f) => now - f.at < FLASH_WINDOW_MS);
        for (const [key, active] of paneActivity(next))
          if (active === true && prev.get(key) === false) flashes.push({ key, at: now });
      }
      snapshot = withTail(next);
      readFailed = next.readErrors.length > 0;
      // workspaces-di2: a view claims to be current only while the change stream that would tell it otherwise is connected
      // (no stream wired yet, before live starts, is the old behaviour).
      load.stale = startedAtInvalidation !== invalidation || next.readErrors.length > 0
        || (load.connection !== undefined && load.connection !== "connected");
      if (!load.stale) { lastConfirmedAt = deps.now(); confirmedThrough = startedAtInvalidation; }
      load.lastSuccessAt = lastConfirmedAt ?? undefined;
    } catch {
      await tailRead;
      if (startedGeneration !== generation || closed) return;
      load.stale = true;
      readFailed = true;
      // rejection-release: the prior snapshot stays (nothing fabricated),
      // in-flight clears below, and the next requested refresh retries
    } finally {
      if (startedGeneration === generation && !closed) {
        load.inFlight = false;
        load.settled = true;
        deps.onFrame();
        armQuietTimer();
      }
    }
  };
  let runRefresh = singleFlight(() => generation === 0 ? readPage() : Promise.resolve());

  const refresh = (): Promise<void> => {
    if (closed) return Promise.resolve();
    syncScope();
    clearQuietTimer();
    return runRefresh();
  };

  return {
    refresh,
    invalidate: () => { invalidation += 1; load.stale = true; return refresh(); },
    signal: (kind) => {
      if (closed) return;
      invalidation += 1;
      // workspaces-zed: a resync (the stream's connect frame, stream.ready) re-baselines the view: it re-reads without claiming a
      // change, so the screen says Refreshing, not Change reported. A change it follows stays outstanding.
      if (kind !== "resync") changeAt = invalidation;
      load.stale = true;
      const due = deps.now() + (kind === "activity" ? ACTIVITY_COALESCE_MS : SIGNAL_COALESCE_MS);
      // A pending re-read covers this change too; it only ever moves EARLIER (a stop during a busy turn is not held to the
      // activity window), never later (a steady stream of hooks cannot postpone it).
      if (signalTimer !== null) {
        if (due >= signalDue) return;
        cancelTimeout(signalTimer);
      }
      signalDue = due;
      signalTimer = scheduleTimeout(() => { signalTimer = null; void refresh(); }, due - deps.now());
      signalTimer.unref?.();
      // workspaces-di2 (verify-qa): draw now. Nothing else is sure to redraw while the re-read waits (reduced motion has no
      // animation frame), so without this the screen says current for the whole coalescing window.
      deps.onFrame();
    },
    connectionStatus: (status) => {
      load.connection = status;
      if (status !== "connected") load.stale = true;
      else {
        // workspaces-di2: the stream is live from here; a read that began before it may have missed a change, so only a read
        // that starts now may clear stale.
        invalidation += 1;
        void refresh();
      }
      deps.onFrame();
    },
    snapshot: () => { syncScope(); return snapshot; },
    load: () => {
      syncScope();
      const aged = lastConfirmedAt !== null && deps.now() - lastConfirmedAt > STALE_AFTER_MS;
      const stale = load.stale === true || aged || unreachable !== undefined;
      const staleCause: LoadState["staleCause"] = !stale ? undefined
        : readFailed ? "read-failed"
        : load.connection === "unavailable" ? "stream-unavailable"
        : load.connection === "dropped" || load.connection === "reconnecting" ? "stream-down"
        : changeAt > confirmedThrough ? "change"
        : aged ? "aged"
        : "pending";
      return { ...load, ...(stale ? { stale: true, staleCause } : {}), ...(unreachable ? { unreachable } : {}) };
    },
    flashes: () => [...flashes],
    close: () => {
      closed = true;
      controller.abort();
      clearQuietTimer();
      if (signalTimer !== null) { cancelTimeout(signalTimer); signalTimer = null; }
    },
  };
}
