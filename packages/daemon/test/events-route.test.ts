import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import type { Hono } from "hono";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { createDaemon } from "../src/startup.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";
import { occupantGeneration } from "../src/domain/occupant-generation.js";

/**
 * Read SSE lines from a streaming response until we have enough or timeout.
 * Returns parsed SSE events as { id, data } objects.
 */
interface SSEEvent { id: string; data: string }

/** Appends the complete SSE blocks in `buffer` (separated by a blank line) to `events`; returns the incomplete tail. */
function takeSSEBlocks(buffer: string, events: SSEEvent[]): string {
  const blocks = buffer.split("\n\n");
  const tail = must(blocks.pop()); // keep incomplete block
  for (const block of blocks) {
    if (!block.trim()) continue;
    let id = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim();
      if (line.startsWith("data:")) data = line.slice(5).trim();
    }
    if (data) events.push({ id, data });
  }
  return tail;
}

/** One read from the stream, or `done` with no value once the clock reaches `untilMs`. */
function readOrTimeout(reader: ReadableStreamDefaultReader<Uint8Array>, untilMs: number): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  return Promise.race([
    reader.read(),
    new Promise<{ done: true }>((resolve) =>
      setTimeout(() => { resolve({ done: true }); }, Math.max(1, untilMs - Date.now()))
    ),
  ]);
}

/** Reads until `count` events arrived, or the stream ends; a wait that runs out gives up through waitTimedOut (workspaces-ktm). */
async function readSSEEvents(res: Response, count: number, timeoutMs = 500): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  const reader = must(res.body).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const bound = waitBound(timeoutMs);
  try {
    while (events.length < count) {
      if (bound.expired()) throw waitTimedOut(`timed out waiting for ${String(count)} SSE events (${String(events.length)} so far)`, bound, JSON.stringify(events));
      const { value, done } = await readOrTimeout(reader, bound.deadline);
      if (done && !value) {
        if (bound.expired()) continue; // the read timed out: give up above
        break; // the stream ended
      }
      if (value) buffer = takeSSEBlocks(buffer + decoder.decode(value, { stream: true }), events);
    }
  } finally {
    reader.cancel().catch(() => { return; });
  }
  return events;
}

/**
 * An observation window (workspaces-ktm): every event the stream sends within `ms`. The window is the behaviour under test (what
 * arrives, and what does NOT, in that time), so it is a fixed time box, not a wait that gives up.
 */
async function collectSSEEvents(res: Response, ms: number): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  const reader = must(res.body).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const { value, done } = await readOrTimeout(reader, end);
    if (done && !value) break;
    if (value) buffer = takeSSEBlocks(buffer + decoder.decode(value, { stream: true }), events);
  }
  reader.cancel().catch(() => { return; });
  return events;
}

describe("SSE events route", () => {
  let db: Database.Database;
  let app: Hono;
  let rigRepo: RigRepository;
  let eventBus: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    const setup = createTestApp(db);
    app = setup.app;
    rigRepo = setup.rigRepo;
    eventBus = setup.eventBus;
  });

  afterEach(() => {
    db.close();
  });

  it("connect to SSE -> receives content-type text/event-stream", async () => {
    const rig = rigRepo.createRig("r01");
    const res = await app.request(`/api/events?rigId=${rig.id}`);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    // Cancel the stream
    void res.body?.cancel();
  });

  it("emit event on bus -> received on stream as SSE data line with id field", async () => {
    const rig = rigRepo.createRig("r01");

    const res = await app.request(`/api/events?rigId=${rig.id}`);

    // Emit after connection
    setTimeout(() => {
      eventBus.emit({ type: "rig.created", rigId: rig.id });
    }, 10);

    const events = await readSSEEvents(res, 1);
    expect(events).toHaveLength(1);
    expect(must(events[0]).id).toBeDefined();
    expect(must(events[0]).id).not.toBe("");
    const parsed = JSON.parse(must(events[0]).data) as { type?: string; rigId?: string };
    expect(parsed.type).toBe("rig.created");
  });

  // workspaces-di2: a client that wants changes, not history (the TUI re-reads its routes on every signal).
  it("since=latest: no history; the first frame is stream.ready with the log's newest seq as its id, then live events", async () => {
    const rig = rigRepo.createRig("r01");
    eventBus.emit({ type: "rig.created", rigId: rig.id });
    const newest = eventBus.emit({ type: "node.added", rigId: rig.id, nodeId: mintNodeId("n1"), logicalId: mintLogicalId("worker") });
    const res = await app.request("/api/events?since=latest");
    setTimeout(() => { eventBus.emit({ type: "node.removed", rigId: rig.id, nodeId: mintNodeId("n1") }); }, 10);
    const events = await readSSEEvents(res, 2);
    expect(events.map((e) => (JSON.parse(e.data) as { type: string }).type)).toEqual(["stream.ready", "node.removed"]);
    expect(must(events[0]).id).toBe(String(newest.seq));
    expect(JSON.parse(must(events[0]).data)).toEqual({ type: "stream.ready", seq: newest.seq });
    expect(Number(must(events[1]).id)).toBeGreaterThan(newest.seq);
  });

  it("since=latest on an empty log starts at 0", async () => {
    const res = await app.request("/api/events?since=latest");
    const events = await readSSEEvents(res, 1);
    expect(events).toEqual([{ id: "0", data: JSON.stringify({ type: "stream.ready", seq: 0 }) }]);
  });

  it("a Last-Event-ID wins over since=latest: the reconnect's gap is replayed and no stream.ready is sent", async () => {
    const rig = rigRepo.createRig("r01");
    const e1 = eventBus.emit({ type: "rig.created", rigId: rig.id });
    const e2 = eventBus.emit({ type: "node.added", rigId: rig.id, nodeId: mintNodeId("n1"), logicalId: mintLogicalId("worker") });
    const res = await app.request("/api/events?since=latest", { headers: { "Last-Event-ID": String(e1.seq) } });
    const events = await readSSEEvents(res, 1);   // a stream.ready would come first: the first frame is the replayed event
    expect(events.map((e) => [(JSON.parse(e.data) as { type: string }).type, e.id])).toEqual([["node.added", String(e2.seq)]]);
  });

  // workspaces-2ml: the activity relay is retired; its delivery row lives on here, on the stream the TUI listens to.
  it("an activity change the oracle emits reaches /api/events as a change notice (identity and seq, no display state)", async () => {
    const svc = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date(0))()) }, eventBus });
    svc.declareRungInventory({ seatNodeId: mintNodeId("node-2ml"), sessionName: mintSessionName("dev-qa@r2ml") }, {
      adapterId: "claude-code-adapter", runtime: "claude-code",
      rungs: [{ rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" }],
    });
    const res = await app.request("/api/events?since=latest");
    setTimeout(() => { svc.declareOccupantSwap(mintNodeId("node-2ml"), occupantGeneration("gen-2ml")); }, 10);
    const events = await readSSEEvents(res, 2);
    const pushed = JSON.parse(must(events[1]).data) as Record<string, unknown>;
    expect(JSON.parse(must(events[0]).data)).toMatchObject({ type: "stream.ready" });
    expect(pushed).toMatchObject({ type: "seat.activity_changed", seatNodeId: "node-2ml", sessionName: "dev-qa@r2ml" });
    expect(must(events[1]).data).not.toMatch(/"display"|"terminalActive"/);   // notification only (the desk ruling the relay carried)
  });

  // workspaces-2ml (verify-qa nit): the relay also carried seat.rung_health; the durable stream carries it end to end.
  it("a rung-health change the oracle emits (a hook rung degraded by contradiction) reaches /api/events with its seat, rung, trust change and reason", async () => {
    const clock = { now: 1_000_000 };
    const svc = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date(clock.now))()) }, eventBus });
    const seat = { seatNodeId: mintNodeId("node-2ml-rung"), sessionName: mintSessionName("dev-qa@r2ml") };
    svc.declareRungInventory(seat, {
      adapterId: "claude-code-adapter", runtime: "claude-code",
      rungs: [
        { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
        { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
      ],
    });
    let seq = 0;
    const report = (rung: "lifecycle-hooks" | "window-sampling", sourceId: string, activity: "working" | "idle-at-prompt") => { svc.reportEvidence({ ...seat, rung, sourceId, seq: ++seq, observedAt: new Date(clock.now).toISOString(), activity }); };
    const res = await app.request("/api/events?since=latest");
    setTimeout(() => {
      // the hook said working once and then fell silent while the sampler keeps seeing the prompt: past the contradiction
      // window the hook rung is degraded, and the degradation is a rung-health event
      report("lifecycle-hooks", "claude:hooks", "working");
      for (let i = 0; i < 12; i++) { clock.now += 1_000; report("window-sampling", "tmux:window-activity", "idle-at-prompt"); }
    }, 10);
    const events = (await collectSSEEvents(res, 500)).map((e) => JSON.parse(e.data) as Record<string, unknown>);
    expect(events[0]).toMatchObject({ type: "stream.ready" });
    const health = events.filter((e) => e["type"] === "seat.rung_health");
    expect(health, JSON.stringify(events)).toHaveLength(1);
    expect(health[0]).toMatchObject({ seatNodeId: "node-2ml-rung", rung: "lifecycle-hooks", from: "authoritative", to: "identity-only" });
    expect(String(must(health[0])["reason"])).toMatch(/contradiction|disagree/i);
  });

  it("Last-Event-ID replay: connect with header, get missed events from DB", async () => {
    const rig = rigRepo.createRig("r01");

    // Pre-emit events before connecting
    const e1 = eventBus.emit({ type: "rig.created", rigId: rig.id });
    const e2 = eventBus.emit({ type: "node.added", rigId: rig.id, nodeId: mintNodeId("n1"), logicalId: mintLogicalId("worker") });

    // Connect with Last-Event-ID = e1.seq (should replay e2 only)
    const res = await app.request(`/api/events?rigId=${rig.id}`, {
      headers: { "Last-Event-ID": String(e1.seq) },
    });

    const events = await readSSEEvents(res, 1);
    expect(events).toHaveLength(1);
    const parsed = JSON.parse(must(events[0]).data) as { type?: string; rigId?: string };
    expect(parsed.type).toBe("node.added");
    expect(must(events[0]).id).toBe(String(e2.seq));
  });

  it("no gap: event emitted during replay window delivered exactly once", async () => {
    const rig = rigRepo.createRig("r01");

    // Pre-emit 2 events
    const e1 = eventBus.emit({ type: "rig.created", rigId: rig.id });
    eventBus.emit({ type: "node.added", rigId: rig.id, nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a") });

    // Connect with Last-Event-ID = e1.seq
    // Then immediately emit another event that could land in the replay/live overlap
    const res = await app.request(`/api/events?rigId=${rig.id}`, {
      headers: { "Last-Event-ID": String(e1.seq) },
    });

    // Emit during the replay window
    setTimeout(() => {
      eventBus.emit({ type: "node.added", rigId: rig.id, nodeId: mintNodeId("n2"), logicalId: mintLogicalId("b") });
    }, 10);

    const events = await collectSSEEvents(res, 1000);

    // Should have exactly 2: the replayed e2 + the live e3
    // e2 should appear exactly once (dedup by seq)
    const seqs = events.map((e) => e.id);
    const uniqueSeqs = new Set(seqs);
    expect(uniqueSeqs.size).toBe(seqs.length); // no duplicates
    expect(events.length).toBe(2);
  });

  it("client disconnect during replay releases the subscription", async () => {
    const rig = rigRepo.createRig("r01");
    eventBus.emit({ type: "rig.created", rigId: rig.id });
    const countBefore = eventBus.subscriberCount;
    const res = await app.request(`/api/events?rigId=${rig.id}`);
    expect(eventBus.subscriberCount).toBe(countBefore + 1);
    await res.body?.cancel();
    await vi.waitFor(() => { expect(eventBus.subscriberCount).toBe(countBefore); }, { timeout: 1000 });
  });

  it("client disconnect -> subscriber cleaned up (subscriberCount drops)", async () => {
    const rig = rigRepo.createRig("r01");
    const countBefore = eventBus.subscriberCount;

    const res = await app.request(`/api/events?rigId=${rig.id}`);

    // Give the stream a moment to establish the subscription
    await new Promise((r) => setTimeout(r, 50));
    expect(eventBus.subscriberCount).toBe(countBefore + 1);

    // Read one event then cancel (disconnect)
    setTimeout(() => {
      eventBus.emit({ type: "rig.created", rigId: rig.id });
    }, 10);
    await readSSEEvents(res, 1);

    // readSSEEvents calls reader.cancel() — give the stream time to clean up
    await new Promise((r) => setTimeout(r, 100));
    expect(eventBus.subscriberCount).toBe(countBefore);
  });

  it("rigId filter: only events for requested rig are streamed", async () => {
    const rig1 = rigRepo.createRig("r01");
    const rig2 = rigRepo.createRig("r02");

    const res = await app.request(`/api/events?rigId=${rig1.id}`);

    setTimeout(() => {
      eventBus.emit({ type: "rig.created", rigId: rig2.id }); // different rig
      eventBus.emit({ type: "rig.created", rigId: rig1.id }); // target rig
    }, 10);

    const events = await readSSEEvents(res, 1);
    expect(events).toHaveLength(1);
    const parsed = JSON.parse(must(events[0]).data) as { type?: string; rigId?: string };
    expect(parsed.rigId).toBe(rig1.id);
  });

  it("missing rigId -> global SSE stream (200)", async () => {
    const res = await app.request("/api/events");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    // Cancel the stream
    if (res.body) {
      const reader = res.body.getReader();
      reader.cancel().catch(() => { return; });
    }
  });

  it("invalid Last-Event-ID (non-numeric) -> treated as 0, replays all", async () => {
    const rig = rigRepo.createRig("r01");
    eventBus.emit({ type: "rig.created", rigId: rig.id });
    eventBus.emit({ type: "node.added", rigId: rig.id, nodeId: mintNodeId("n1"), logicalId: mintLogicalId("worker") });

    const res = await app.request(`/api/events?rigId=${rig.id}`, {
      headers: { "Last-Event-ID": "garbage" },
    });

    // Should replay all events (treating malformed as 0)
    const events = await readSSEEvents(res, 2);
    expect(events).toHaveLength(2);
  });

  it("SSE id field matches event seq number", async () => {
    const rig = rigRepo.createRig("r01");
    const emitted = eventBus.emit({ type: "rig.created", rigId: rig.id });

    const res = await app.request(`/api/events?rigId=${rig.id}`, {
      headers: { "Last-Event-ID": "0" },
    });

    const events = await readSSEEvents(res, 1);
    expect(must(events[0]).id).toBe(String(emitted.seq));
  });

  it("production app mounts /api/events (regression)", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");

    const { app: prodApp, db: prodDb, deps } = await createDaemon({ tmuxExec });
    const rig = deps.rigRepo.createRig("r01");

    const res = await prodApp.request(`/api/events?rigId=${rig.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    void res.body?.cancel();

    prodDb.close();
  });
});
