import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { createLiveRefresh } from "../src/live.js";
import { emptySnapshot } from "../src/state.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

const denial = () => Response.json({ error: "outside_tailnet", what_to_do: "Connect first." }, { status: 403 });
const errorOf = (promise: Promise<unknown>): Promise<{ value?: unknown; error?: unknown }> =>
  promise.then(value => ({ value }), (error: unknown) => ({ error }));

describe("ambient refusal and in-flight work", () => {
  it("aborts every outstanding request when a refusal is detected", async () => {
    const signals: AbortSignal[] = [];
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: async (url, init) => {
      if (new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname === "/api/rigs/summary") return denial();
      const signal = init?.signal;
      if (!signal) throw new Error("fixture expected a signal");
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new Error("aborted")); }, { once: true }); });
    } });
    const first = errorOf(client.ps());
    const second = errorOf(client.projects());
    await errorOf(client.rigsSummary());
    expect(report).toHaveBeenCalledOnce();
    expect(signals).toHaveLength(2);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect((await first).error).toBeInstanceOf(Error);
    expect((await second).error).toBeInstanceOf(Error);
  });
  it("does not start another fetch after detecting a refusal", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(denial()));
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl });
    await errorOf(client.rigsSummary());
    await errorOf(client.ps());
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("rejects a late successful response even if its transport ignores abort", async () => {
    let deliver: ((response: Response) => void) | undefined;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: async (url) => {
      if (new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname === "/api/rigs/summary") return denial();
      return new Promise<Response>(resolve => { deliver = resolve; });
    } });
    const late = errorOf(client.ps());
    const deliverResponse = must(deliver, "deliver callback");
    await errorOf(client.rigsSummary());
    deliverResponse(Response.json({ success: "late data must not render" }));
    expect((await late).error).toBeInstanceOf(Error);
  });
  it("rejects a late event stream even if its transport ignores abort", async () => {
    let deliver: ((response: Response) => void) | undefined;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: async (url) => {
      if (new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname === "/api/rigs/summary") return denial();
      return new Promise<Response>(resolve => { deliver = resolve; });
    } });
    const late = errorOf(client.openFleetEvents(null));
    const deliverResponse = must(deliver, "deliver callback");
    await errorOf(client.rigsSummary());
    deliverResponse(new Response("data: late\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
    expect((await late).error).toBeInstanceOf(Error);
  });
  it("rejects a successful body that completes after refusal detection", async () => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream: ReadableStream<Uint8Array> = new ReadableStream({ start(controller) { body = controller; } });
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: (url) =>
      Promise.resolve(new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname === "/api/rigs/summary" ? denial() : new Response(stream, { status: 200 })) });
    const late = errorOf(client.ps());
    await errorOf(client.rigsSummary());
    const controller = must(body, "stream controller");
    controller.enqueue(new TextEncoder().encode('{"success":"late body must not render"}'));
    controller.close();
    expect((await late).error).toBeInstanceOf(Error);
  });
  it("does not render or apply late data after the session stops", async () => {
    let deliver: ((response: Response) => void) | undefined;
    let applied = false;
    let frames = 0;
    let framesAtRefusal = -1;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report: () => {
      live.close();
      framesAtRefusal = frames;
    } }, fetchImpl: async (url) => {
      if (new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname === "/api/rigs/summary") return denial();
      return new Promise<Response>(resolve => { deliver = resolve; });
    } });
    const live = createLiveRefresh({ now: () => 0, onFrame: () => { frames++; }, hydrate: async () => {
      await client.ps();
      applied = true;
      return { ...emptySnapshot(), readErrors: ["late data rendered"] };
    } });
    const before = live.snapshot();
    const pending = live.refresh();
    const deliverResponse = must(deliver, "deliver callback");
    await errorOf(client.rigsSummary());
    expect(framesAtRefusal).toBeGreaterThanOrEqual(0);
    deliverResponse(Response.json({ success: "late" }));
    await pending;
    expect(applied).toBe(false);
    expect(frames).toBe(framesAtRefusal);
    expect(live.snapshot()).toEqual(before);
  });
});
