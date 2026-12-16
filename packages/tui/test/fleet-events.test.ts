import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { fleetSignalKind, fleetSignalOf } from "../src/daemon-events.js";
import { subscribeEventStream } from "../src/live-events.js";
import { ACTIVITY_COALESCE_MS, createLiveRefresh, SIGNAL_COALESCE_MS, STALE_AFTER_MS, QUIET_REFRESH_MS } from "../src/live.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import type { FleetSignal, FleetSnapshot } from "../src/types.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

// workspaces-di2 (+ 9ll, azi): the TUI learned of a stopped seat, a question and its answer, queue items and seat additions
// only on its 30 s re-read, because its push came from a relay that forwards activity alone. It now listens to the daemon's
// durable change stream (/api/events), translated into its own signals, and re-reads on each.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

afterEach(() => { vi.useRealTimers(); });

/** Every `type` literal of the daemon's RigEvent union (packages/daemon/src/domain/rig-event-types.ts), read from source. */
function rigEventTypes(): string[] {
  const source = readFileSync(join(repoRoot, "packages/daemon/src/domain/rig-event-types.ts"), "utf8");
  const start = source.indexOf("export type RigEvent =");
  const end = source.indexOf("export type PersistedEvent", start);
  const body = source.slice(start, end).split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
  const types: Set<string> = new Set();
  for (const match of body.matchAll(/\btype:\s*((?:"[^"]+"\s*\|?\s*)+)/g))
    for (const literal of must(match[1], "type union").matchAll(/"([^"]+)"/g)) types.add(must(literal[1], "type literal"));
  return [...types].sort();
}

describe("the daemon-event adapter (anti-corruption: daemon names in, fleet signals out)", () => {
  it("names the changes the three beads measured", () => {
    expect(Object.fromEntries([
      "session.stopped", "session.status_changed", "seat.fresh_launched",             // di2: a seat's lifecycle
      "seat.question_held", "seat.question_auto_answered", "seat.attention_cleared",  // 9ll: a question and its answer
      "queue.created", "queue.updated", "qitem.fallback_routed",                      // azi: queue items
      "node.added", "node.removed", "rig.expanded", "pod.deleted",                    // azi: seats added and removed
      "seat.activity_changed", "seat.rung_health", "proof.judged", "proof.sources_changed", // what the old relay carried
      "stream.ready",
    ].map((type) => [type, fleetSignalKind(type)]))).toEqual({
      "session.stopped": "seat-lifecycle", "session.status_changed": "seat-lifecycle", "seat.fresh_launched": "seat-lifecycle",
      "seat.question_held": "attention", "seat.question_auto_answered": "attention", "seat.attention_cleared": "attention",
      "queue.created": "queue", "queue.updated": "queue", "qitem.fallback_routed": "queue",
      "node.added": "membership", "node.removed": "membership", "rig.expanded": "membership", "pod.deleted": "membership",
      "seat.activity_changed": "activity", "seat.rung_health": "activity", "proof.judged": "proof", "proof.sources_changed": "proof",
      "stream.ready": "resync",
    });
  });

  it("drops no daemon event: every RigEvent type is a signal, and exactly these have no closer name than `other`", () => {
    const types = rigEventTypes();
    expect(types.length).toBeGreaterThanOrEqual(100);   // the union was read, not an empty match
    expect(types).toContain("session.stopped");
    expect(types.filter((type) => fleetSignalOf({ type }) === null)).toEqual([]);
    // A new daemon type lands here as a diff: name it (or accept `other`) on purpose.
    expect(types.filter((type) => fleetSignalKind(type) === "other")).toEqual([
      "agent.session_identity", "binding.updated", "bundle.created", "chat.message", "classifier.dead", "classifier.lease_acquired",
      "classifier.lease_expired", "classifier.reclaimed", "continuity.degraded", "continuity.sync", "event.delivery_poisoned",
      "kernel.agent.degraded", "mission_control.action_executed", "mission_control.cli_drift_detected",
      "mission_control.notification_failed", "mission_control.notification_sent", "package.install_failed", "package.installed",
      "package.planned", "package.rolledback", "package.validated", "project.classified", "simulator.erased", "snapshot.created",
      "stream.emitted", "transport.prompt_override", "view.changed", "watchdog.evaluation_fired", "watchdog.evaluation_skipped",
      "watchdog.evaluation_terminal", "watchdog.job_registered", "watchdog.job_stopped", "workflow.completed", "workflow.failed",
      "workflow.instantiated", "workflow.next_qitem_projected", "workflow.resumed", "workflow.revised",
      "workflow.routing_table_changed", "workflow.step_closed", "workflow_spec.removed",
    ]);
  });

  it("a type it does not know is still a change (`other`); a frame that is not an event is nothing", () => {
    expect(fleetSignalOf({ type: "a.type_from_a_newer_daemon", rigId: "r" })).toEqual({ kind: "other" });
    expect([fleetSignalOf(null), fleetSignalOf("session.stopped"), fleetSignalOf({}), fleetSignalOf({ type: "" }), fleetSignalOf({ type: 3 })])
      .toEqual([null, null, null, null, null]);
  });

  it("carries nothing but the kind: no daemon field reaches the view", () => {
    expect(fleetSignalOf({ type: "session.stopped", rigId: "r", nodeId: "n", sessionName: "dev-qa@r", seq: 9 })).toEqual({ kind: "seat-lifecycle" });
  });
});

describe("the daemon client opens the durable stream", () => {
  function recording(): { fetchImpl: typeof fetch; calls: { url: string; headers: Record<string, string> }[] } {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return Promise.resolve(new Response("", { headers: { "content-type": "text/event-stream" } }));
    };
    return { fetchImpl, calls };
  }

  it("a first connect asks for no history; a reconnect sends Last-Event-ID and no since", async () => {
    const { fetchImpl, calls } = recording();
    const client = new DaemonClient({ baseUrl: "http://daemon.test", fetchImpl });
    await client.openFleetEvents(null);
    await client.openFleetEvents("41");
    expect(calls.map((c) => [c.url, c.headers["last-event-id"] ?? null, c.headers["accept"]])).toEqual([
      ["http://daemon.test/api/events?since=latest", null, "text/event-stream"],
      ["http://daemon.test/api/events", "41", "text/event-stream"],
    ]);
  });

  it("an answer that is not an event stream disables the leg (null)", async () => {
    const client = new DaemonClient({ baseUrl: "http://daemon.test", fetchImpl: () => Promise.resolve(new Response("{}", { status: 404 })) });
    expect(await client.openFleetEvents(null)).toBeNull();
  });
});

describe("the change stream resumes where it left off", () => {
  interface Stream { server: Server; url: string; opens: IncomingHttpHeaders[]; write: (frame: string) => void; drop: () => void }
  function sse(): Promise<Stream> {
    return new Promise((resolve) => {
      const open: Set<ServerResponse> = new Set();
      const opens: IncomingHttpHeaders[] = [];
      const server = createServer((req, res) => {
        opens.push(req.headers);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": open\n\n");
        open.add(res);
        req.on("close", () => open.delete(res));
      });
      server.listen(0, "127.0.0.1", () => { resolve({
        server, url: `http://127.0.0.1:${String((server.address() as { port: number }).port)}`, opens,
        write: (frame) => { for (const res of open) res.write(frame); },
        drop: () => { for (const res of open) res.destroy(); open.clear(); },
      }); });
    });
  }
  async function until(what: string, cond: () => boolean): Promise<void> {
    const bound = waitBound(3_000);
    while (!cond()) {
      if (bound.expired()) throw waitTimedOut(what, bound);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("a reconnect opens with the id of the last whole frame, never one cut off before its end", async () => {
    const s = await sse();
    const seen: FleetSignal[] = [];
    const sub = subscribeEventStream({ open: (lastEventId) => fetch(`${s.url}/api/events`, { headers: lastEventId === null ? {} : { "last-event-id": lastEventId } }),
      translate: fleetSignalOf, onEvent: (signal) => seen.push(signal), reconnectDelayMs: 10 });
    try {
      await until("the stream opened", () => s.opens.length === 1);
      expect(must(s.opens[0], "first open")["last-event-id"]).toBeUndefined();
      s.write(`id: 7\ndata: ${JSON.stringify({ type: "stream.ready", seq: 7 })}\n\n`);
      s.write(`id: 8\ndata: ${JSON.stringify({ type: "session.stopped", rigId: "r" })}\n\n`);
      await until("two signals", () => seen.length === 2);
      s.write(`id: 9\ndata: ${JSON.stringify({ type: "queue.created" })}`);   // no blank line: the frame never ends
      await new Promise((r) => setTimeout(r, 50));
      s.drop();
      await until("the reconnect", () => s.opens.length === 2);
      expect(must(s.opens[1], "second open")["last-event-id"]).toBe("8");
      expect(seen).toEqual([{ kind: "resync" }, { kind: "seat-lifecycle" }]);
    } finally { sub.close(); s.server.closeAllConnections(); s.server.close(); }
  }, 3_000 * MAX_LOAD_SCALE + 5_000);

  // workspaces-zed (verify-qa, di2 third round): the daemon's first frame, stream.ready, says the stream is live and nothing has
  // changed yet. Wired as main.ts wires it, it re-baselines the view without claiming a change; a real change still does.
  it("the connect frame (stream.ready) re-reads without saying Change reported; a change after it still says so", async () => {
    const s = await sse();
    const lines: string[] = [];
    const live: ReturnType<typeof createLiveRefresh> = createLiveRefresh({
      hydrate: () => Promise.resolve(emptySnapshot()), now: () => Date.now(),
      onFrame: () => {
        const view = createViewState({ instanceId: "zed", getSnapshot: () => live.snapshot() });
        const screen = renderScreen(view.get(), live.snapshot(), { cols: 160, rows: 34, nowMs: 0, colorMode: "16", load: live.load() });
        lines.push(screen.lines.find((line) => line.includes("cmd ▸")) ?? "");
      } });
    const seen: FleetSignal[] = [];
    const sub = subscribeEventStream({ open: (lastEventId) => fetch(`${s.url}/api/events`, { headers: lastEventId === null ? {} : { "last-event-id": lastEventId } }),
      translate: fleetSignalOf, onEvent: (signal) => { seen.push(signal); live.signal(signal.kind); }, onStatus: (status) => { live.connectionStatus(status); },
      reconnectDelayMs: 10 });
    try {
      await until("the stream opened", () => s.opens.length === 1);
      s.write(`id: 7\ndata: ${JSON.stringify({ type: "stream.ready", seq: 7 })}\n\n`);
      await until("the connect frame", () => seen.length === 1);
      await until("the view re-baselined", () => !live.load().stale && !live.load().inFlight);
      expect(seen).toEqual([{ kind: "resync" }]);
      expect(lines.filter((l) => l.includes("Change reported")), lines.join("\n")).toEqual([]);
      expect(live.load().staleCause).toBeUndefined();
      // control: a real change on the same stream still says so
      s.write(`id: 8\ndata: ${JSON.stringify({ type: "session.stopped", rigId: "r" })}\n\n`);
      await until("the change", () => seen.length === 2);
      expect(lines.some((l) => l.includes("Change reported · refreshing…")), lines.join("\n")).toBe(true);
    } finally { sub.close(); live.close(); s.server.closeAllConnections(); s.server.close(); }
  }, 3_000 * MAX_LOAD_SCALE + 5_000);

  it("a frame the adapter does not translate reaches no consumer, and still moves the resume point", async () => {
    const s = await sse();
    const seen: FleetSignal[] = [];
    const sub = subscribeEventStream({ open: (lastEventId) => fetch(`${s.url}/api/events`, { headers: lastEventId === null ? {} : { "last-event-id": lastEventId } }),
      translate: fleetSignalOf, onEvent: (signal) => seen.push(signal), reconnectDelayMs: 10 });
    try {
      await until("the stream opened", () => s.opens.length === 1);
      s.write(`id: 12\ndata: ${JSON.stringify({ notAnEvent: true })}\n\n`);
      s.write(`id: 13\ndata: ${JSON.stringify({ type: "node.added" })}\n\n`);
      await until("one signal", () => seen.length === 1);
      s.drop();
      await until("the reconnect", () => s.opens.length === 2);
      expect(must(s.opens[1], "second open")["last-event-id"]).toBe("13");
      expect(seen).toEqual([{ kind: "membership" }]);
    } finally { sub.close(); s.server.closeAllConnections(); s.server.close(); }
  }, 3_000 * MAX_LOAD_SCALE + 5_000);
});

describe("signals re-read the view, coalesced, and staleness is honest", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise: Promise<T> = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  }

  it("a signal marks the view stale at once; a burst of them is one re-read after the coalescing window", async () => {
    vi.useFakeTimers();
    const hydrate = vi.fn(() => Promise.resolve(emptySnapshot()));
    const live = createLiveRefresh({ hydrate, onFrame: () => { /* noop */ }, now: () => Date.now() });
    live.connectionStatus("connected");
    await vi.advanceTimersByTimeAsync(0);
    const before = hydrate.mock.calls.length;
    expect(live.load().stale).toBe(false);
    for (let i = 0; i < 5; i++) live.signal("queue");
    expect(live.load().stale).toBe(true);
    await vi.advanceTimersByTimeAsync(SIGNAL_COALESCE_MS - 1);
    expect(hydrate.mock.calls.length).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(hydrate.mock.calls.length).toBe(before + 1);
    expect(live.load().stale).toBe(false);
    live.close();
  });

  // workspaces-di2 + w90 (the CoS's choice A): a working seat's hooks arrive as a steady stream of activity signals.
  it("busy ceiling: activity signals every 100 ms for 10 s re-read the view about once a second, never more", async () => {
    vi.useFakeTimers();
    const hydrate = vi.fn(() => Promise.resolve(emptySnapshot()));
    const live = createLiveRefresh({ hydrate, onFrame: () => { /* noop */ }, now: () => Date.now() });
    live.connectionStatus("connected");
    await vi.advanceTimersByTimeAsync(0);
    const before = hydrate.mock.calls.length;
    for (let i = 0; i < 100; i++) { live.signal("activity"); await vi.advanceTimersByTimeAsync(100); }
    const reads = hydrate.mock.calls.length - before;
    expect(ACTIVITY_COALESCE_MS).toBe(1_000);
    expect(reads).toBeGreaterThanOrEqual(9);    // still followed: each second's activity is shown within the second
    expect(reads).toBeLessThanOrEqual(10);      // the ceiling: one re-read per second, whatever the hook rate
    live.close();
  });

  it("while activity is busy, a stop, a question or a queue change still re-reads within the short window", async () => {
    vi.useFakeTimers();
    const hydrate = vi.fn(() => Promise.resolve(emptySnapshot()));
    const live = createLiveRefresh({ hydrate, onFrame: () => { /* noop */ }, now: () => Date.now() });
    live.connectionStatus("connected");
    await vi.advanceTimersByTimeAsync(0);
    for (const kind of ["seat-lifecycle", "attention", "queue", "membership"] as const) {
      live.signal("activity");                        // a busy seat: a re-read is pending a second out
      await vi.advanceTimersByTimeAsync(100);
      const before = hydrate.mock.calls.length;
      live.signal(kind);
      await vi.advanceTimersByTimeAsync(SIGNAL_COALESCE_MS);
      expect(hydrate.mock.calls.length - before, kind).toBe(1);
      expect(live.load().stale, kind).toBe(false);
      await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);   // nothing left pending: the earlier read covered the activity
      expect(hydrate.mock.calls.length - before, kind).toBe(1);
    }
    live.close();
  });

  it("a read that began before the stream connected does not clear stale; the read after it does", async () => {
    const first = deferred<FleetSnapshot>();
    const second = deferred<FleetSnapshot>();
    let calls = 0;
    const hydrate = vi.fn(() => { calls += 1; return calls === 1 ? first.promise : second.promise; });
    const frames: boolean[] = [];
    const live = createLiveRefresh({ hydrate, onFrame: () => { if (!live.load().inFlight) frames.push(live.load().stale ?? false); }, now: () => Date.now() });
    live.connectionStatus("reconnecting");
    const early = live.refresh();
    live.connectionStatus("connected");          // the stream is live only from here
    frames.length = 0;
    first.resolve(emptySnapshot());
    await vi.waitFor(() => { expect(hydrate).toHaveBeenCalledTimes(2); });   // the trailing read, started after the connect
    expect(frames).toEqual([true]);              // the early read settled, and did not clear stale
    second.resolve(emptySnapshot());
    await early;
    expect(frames).toEqual([true, false]);       // the read after the connect did
    live.close();
  });

  it("while the stream is down, even a successful read is stale", async () => {
    const hydrate = vi.fn(() => Promise.resolve(emptySnapshot()));
    const live = createLiveRefresh({ hydrate, onFrame: () => { /* noop */ }, now: () => Date.now() });
    live.connectionStatus("dropped");
    await live.refresh();
    expect(hydrate).toHaveBeenCalled();
    expect(live.load().stale).toBe(true);
    live.close();
  });

  it("an unconfirmed read is stale after one quiet window plus margin, not after a minute", async () => {
    let now = 1_000_000;
    const hydrate = vi.fn(() => Promise.resolve(emptySnapshot()));
    const live = createLiveRefresh({ hydrate, onFrame: () => { /* noop */ }, now: () => now, setTimeout: () => ({}), clearTimeout: () => { /* noop */ } });
    await live.refresh();
    expect(STALE_AFTER_MS).toBe(QUIET_REFRESH_MS + 5_000);
    now += STALE_AFTER_MS;
    expect(live.load().stale).toBe(false);
    now += 1;
    expect(live.load().stale).toBe(true);
    live.close();
  });
});

describe("a stale view is drawn at once and says why (verify-qa's FAIL at 9819d8283)", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise: Promise<T> = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  }
  /** What main.ts draws: the screen's command line, rendered from the refresh owner's current state on every frame. */
  function screenLine(live: ReturnType<typeof createLiveRefresh>): string {
    const view = createViewState({ instanceId: "di2", getSnapshot: () => live.snapshot() });
    const screen = renderScreen(view.get(), live.snapshot(), { cols: 160, rows: 34, nowMs: 0, colorMode: "16", load: live.load() });
    return screen.lines.find((line) => line.includes("cmd ▸")) ?? "";
  }

  it("under reduced motion, a signal draws a frame at once that says a change is being re-read; the re-read clears it", async () => {
    vi.useFakeTimers();
    process.env["OPENRIG_REDUCED_MOTION"] = "1";
    try {
      const frames: string[] = [];
      const live: ReturnType<typeof createLiveRefresh> = createLiveRefresh({
        hydrate: () => Promise.resolve(emptySnapshot()), onFrame: () => { frames.push(screenLine(live)); }, now: () => Date.now() });
      live.connectionStatus("connected");
      await vi.advanceTimersByTimeAsync(0);
      expect(frames.at(-1)).toContain("Tab complete");
      frames.length = 0;
      live.signal("queue");
      expect(frames).toHaveLength(1);                        // drawn now, not when the coalesced re-read starts
      expect(frames[0]).toContain("Change reported · refreshing…");
      expect(live.load().staleCause).toBe("change");
      await vi.advanceTimersByTimeAsync(SIGNAL_COALESCE_MS);
      expect(frames.at(-1)).toContain("Tab complete");
      live.close();
    } finally { delete process.env["OPENRIG_REDUCED_MOTION"]; }
  });

  // workspaces-di2 (verify-qa review 2): one row per cause, each in words true for it.
  function liveWith(hydrate: () => Promise<FleetSnapshot>, now: () => number = () => Date.now()) {
    return createLiveRefresh({ hydrate, onFrame: () => { /* noop */ }, now, setTimeout: () => ({}), clearTimeout: () => { /* noop */ } });
  }

  it("read-failed: a read that fails says Could not refresh", async () => {
    let fail = false;
    const live = liveWith(() => (fail ? Promise.reject(new Error("no answer")) : Promise.resolve(emptySnapshot())));
    live.connectionStatus("connected");
    await live.refresh();
    fail = true;
    await live.refresh();
    expect(live.load().staleCause).toBe("read-failed");
    expect(screenLine(live)).toContain("Could not refresh");
    live.close();
  });

  it("stream-unavailable: a daemon with no change stream (disabled for good, never retried) says Live updates unavailable", async () => {
    const live = liveWith(() => Promise.resolve(emptySnapshot()));
    let opens = 0;
    const sub = subscribeEventStream({ open: () => { opens += 1; return Promise.resolve(null); }, translate: fleetSignalOf,
      onEvent: () => { /* noop */ }, onStatus: (status) => { live.connectionStatus(status); }, reconnectDelayMs: 5 });
    await vi.waitFor(() => { expect(live.load().connection).toBe("unavailable"); });
    await live.refresh();
    await new Promise((r) => setTimeout(r, 50));
    expect(opens).toBe(1);
    expect(live.load().staleCause).toBe("stream-unavailable");
    expect(screenLine(live)).toContain("Live updates unavailable");
    expect(screenLine(live)).not.toContain("reconnecting");
    sub.close(); live.close();
  });

  it("stream-down: a dropped stream that is reconnecting says so", async () => {
    const live = liveWith(() => Promise.resolve(emptySnapshot()));
    live.connectionStatus("connected");
    await live.refresh();
    for (const status of ["dropped", "reconnecting"] as const) {
      live.connectionStatus(status);
      expect(live.load().staleCause, status).toBe("stream-down");
      expect(screenLine(live), status).toContain("Live updates down · reconnecting");
    }
    live.close();
  });

  it("change: a reported change says Change reported until a read that started after it confirms, the read in flight included", async () => {
    vi.useFakeTimers();
    let release: ((s: FleetSnapshot) => void) | null = null;
    const live = createLiveRefresh({ hydrate: () => release === null ? Promise.resolve(emptySnapshot()) : new Promise((r) => { release = r; }),
      onFrame: () => { /* noop */ }, now: () => Date.now() });
    live.connectionStatus("connected");
    await vi.advanceTimersByTimeAsync(0);
    release = () => { /* noop */ };                                   // from here a read waits until released
    live.signal("queue");
    expect(screenLine(live)).toContain("Change reported · refreshing…");   // scheduled
    await vi.advanceTimersByTimeAsync(SIGNAL_COALESCE_MS);
    expect(live.load().inFlight).toBe(true);
    expect(screenLine(live)).toContain("Change reported · refreshing…");   // in flight
    release(emptySnapshot());
    await vi.advanceTimersByTimeAsync(0);
    expect(live.load().stale).toBeFalsy();
    expect(screenLine(live)).toContain("Tab complete");
    live.close();
  });

  it("resync (workspaces-zed): re-reads the view saying Refreshing, not Change reported, and leaves an outstanding change outstanding", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const live = createLiveRefresh({ hydrate: () => { reads += 1; return Promise.resolve(emptySnapshot()); }, onFrame: () => { /* noop */ }, now: () => Date.now() });
    live.connectionStatus("connected");
    await vi.advanceTimersByTimeAsync(0);
    const before = reads;
    live.signal("resync");
    expect(live.load()).toMatchObject({ stale: true, staleCause: "pending" });
    expect(screenLine(live)).toContain("Refreshing…");
    expect(screenLine(live)).not.toContain("Change reported");
    await vi.advanceTimersByTimeAsync(SIGNAL_COALESCE_MS);
    expect(reads).toBe(before + 1);                                       // it re-reads (re-baselines)
    expect(live.load().stale).toBeFalsy();
    // a change already reported is not cleared by a resync that follows it
    live.signal("queue");
    live.signal("resync");
    expect(live.load().staleCause).toBe("change");
    live.close();
  });

  it("aged: a good read not confirmed within the bound says Last refreshed <time>, not Could not refresh", async () => {
    let now = Date.parse("2026-11-20T12:00:00Z");
    const live = liveWith(() => Promise.resolve(emptySnapshot()), () => now);
    live.connectionStatus("connected");
    live.signal("queue");          // a change, then a read that started after it: the change is confirmed, not outstanding
    await live.refresh();
    now += STALE_AFTER_MS + 1;
    expect(live.load().staleCause).toBe("aged");
    expect(screenLine(live)).toContain("Last refreshed ");
    expect(screenLine(live)).not.toContain("Could not refresh");
    live.close();
  });

  it("pending: a read begun before a reconnect settles stale, and the frame says Refreshing, not a failure", async () => {
    const first = deferred<FleetSnapshot>();
    const second = deferred<FleetSnapshot>();
    let calls = 0;
    const lines: string[] = [];
    const live: ReturnType<typeof createLiveRefresh> = createLiveRefresh({ hydrate: () => { calls += 1; return calls === 1 ? first.promise : second.promise; },
      onFrame: () => { const l = live.load(); if (!l.inFlight && l.stale) lines.push(`${String(l.staleCause)} ${screenLine(live)}`); }, now: () => Date.now() });
    live.connectionStatus("reconnecting");
    const early = live.refresh();
    live.connectionStatus("connected");
    lines.length = 0;
    first.resolve(emptySnapshot());
    await vi.waitFor(() => { expect(calls).toBe(2); });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^pending .*Refreshing…/);
    expect(lines[0]).not.toContain("Could not refresh");
    second.resolve(emptySnapshot());
    await early;
    live.close();
  });
});
