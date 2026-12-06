import { expect, it, vi } from "vitest";
import { subscribeEventStream } from "../src/live-events.js";
// workspaces-2ml: these rows pinned the activity relay's subscription; they now pin the generic change stream it was built on.
const notice = (data: unknown) => data as { type: string; seatNodeId?: string; seq?: number };

it("backs off repeated drops until notifications resume, and cancels on shutdown", async () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  const arrivals: number[] = [];
  const events: unknown[] = [];
  const sub = subscribeEventStream({ translate: notice,
    reconnectDelayMs: 80,
    open: () => {
      arrivals.push(Date.now() - startedAt);
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          if (arrivals.length === 5) return; // recovered, quiet stream stays open
          const frame = arrivals.length === 4
            ? 'data: {"type":"seat.activity_changed","seq":7}\n\n'
            : ": connected\n\n";
          controller.enqueue(new TextEncoder().encode(frame));
          controller.close();
        },
      })));
    },
    onEvent: event => events.push(event),
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(arrivals).toEqual([0]);
    await vi.advanceTimersByTimeAsync(80);
    expect(arrivals).toEqual([0, 80]);
    await vi.advanceTimersByTimeAsync(160);
    expect(arrivals).toEqual([0, 80, 240]);
    await vi.advanceTimersByTimeAsync(320);
    expect(arrivals).toEqual([0, 80, 240, 560]);
    expect(events).toEqual([{ type: "seat.activity_changed", seq: 7 }]);
    await vi.advanceTimersByTimeAsync(80);
    expect(arrivals).toEqual([0, 80, 240, 560, 640]);
    sub.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(arrivals).toHaveLength(5);
  } finally {
    sub.close();
    vi.useRealTimers();
  }
});
