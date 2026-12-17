import { createRouteApp } from "../middleware/json-body-error.js";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import { type RigId, rigId as mintRigId } from "../domain/rig-id.js";
import type { Hono } from "hono";

export const eventsRoute: Hono = createRouteApp();

function getEventBus(c: { get: (key: string) => unknown }): EventBus {
  return c.get("eventBus") as EventBus;
}

eventsRoute.get("/", (c) => {
  const rigId = c.req.query("rigId"); // Optional — omit for global stream

  const lastEventIdHeader = c.req.header("Last-Event-ID");
  const lastEventId = parseInt(lastEventIdHeader ?? "0", 10);
  let lastSeq = isNaN(lastEventId) ? 0 : lastEventId;
  // workspaces-di2: `since=latest` asks for no history. A client that applies no event as state (the TUI re-reads its routes
  // on every signal) gains nothing from the whole log on its first connect. The stream starts at the log's newest seq, taken
  // AFTER subscribing so nothing falls between, and its first frame (`stream.ready`, id = that seq) says the subscription is
  // live and where a reconnect resumes. A Last-Event-ID (a reconnect) wins: its gap is replayed as usual.
  const fromLatest = c.req.query("since") === "latest" && lastEventIdHeader === undefined;

  const eventBus = getEventBus(c);

  return streamSSE(c, async (stream) => {
    // Buffer for live events arriving during replay
    const buffer: PersistedEvent[] = [];
    let replaying = true;
    let maxReplayedSeq = lastSeq;

    // 1. Subscribe to live bus BEFORE replay query (no gap)
    const unsubscribe = eventBus.subscribe((event) => {
      // Rig-scoped: filter by rigId. Global: accept all events.
      if (rigId) {
        const eventRigId = "rigId" in event ? (event as { rigId: RigId }).rigId : null;
        if (eventRigId !== rigId) return;
      }
      if (replaying) {
        buffer.push(event);
      } else {
        // Stream directly — skip if already sent during replay
        if (event.seq <= maxReplayedSeq) return;
        const ignoreSseWriteError = (): void => undefined;
        stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) }).catch(ignoreSseWriteError);
      }
    });

    const aborted: Promise<void> = new Promise((resolve) => {
      stream.onAbort(() => { resolve(); });
    });

    try {
      if (fromLatest) {
        lastSeq = eventBus.latestSeq();
        maxReplayedSeq = lastSeq;
        await stream.writeSSE({ id: String(lastSeq), data: JSON.stringify({ type: "stream.ready", seq: lastSeq }) });
      }
      // 2. Replay missed events from DB
      const missed = fromLatest ? [] : rigId
        ? eventBus.replaySince(lastSeq, mintRigId(rigId))
        : eventBus.replayAll(lastSeq);
      for (const event of missed) {
        await stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
        if (event.seq > maxReplayedSeq) maxReplayedSeq = event.seq;
      }

      // 3. Drain buffer while still in replaying mode (new live events
      //    continue to buffer, preserving monotonic ordering)
      //    Drain in a loop since new events may arrive during drain.
      while (buffer.length > 0) {
        const snapshot = buffer.splice(0);
        for (const event of snapshot) {
          if (event.seq <= maxReplayedSeq) continue; // dedup
          await stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
          if (event.seq > maxReplayedSeq) maxReplayedSeq = event.seq;
        }
      }

      // 4. Switch to live mode — new events go directly to stream
      replaying = false;

      // 4. Keep stream alive until client disconnects
      await aborted;
    } finally {
      unsubscribe();
    }
  });
});
