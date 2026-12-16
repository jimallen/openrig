import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";

const hint = "Connect first.";
describe("bounded event-stream refusal body", () => {
  it.each([503, 200])("reports a complete guided JSON response at HTTP %s and disables the stream", async status => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => Promise.resolve(Response.json({ error: "denied", what_to_do: hint }, { status })) });
    await expect(client.openFleetEvents(null)).resolves.toBeNull();
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "ambient", whatToDo: hint }));
  });
  it.each(["not JSON", "{}", '{"what_to_do":"   "}'])("ignores a completed unguided or invalid body %#", async body => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => Promise.resolve(new Response(body, { status: 503, headers: { "content-type": "application/json" } })) });
    await expect(client.openFleetEvents(null)).resolves.toBeNull();
    expect(report).not.toHaveBeenCalled();
  });
  it("cancels a JSON body that finishes after the read deadline without claiming a refusal", async () => {
    const report = vi.fn();
    const cancel = vi.fn();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stream: ReadableStream<Uint8Array> = new ReadableStream({ start(controller) {
      timer = setTimeout(() => { controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: "denied", what_to_do: hint }))); controller.close(); }, 120);
    }, cancel() { if (timer) clearTimeout(timer); cancel(); } });
    const response = new Response(stream, { status: 503, headers: { "content-type": "application/json" } });
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, refusalBodyReadMs: 20,
      fetchImpl: () => Promise.resolve(response) });
    await expect(client.openFleetEvents(null)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });
  it("ignores a late body even if cancellation does not stop the reader", async () => {
    const report = vi.fn();
    type ReadResult = { done: false; value: Uint8Array } | { done: true; value?: undefined };
    let deliver: ((result: ReadResult) => void) | undefined;
    const read = vi.fn()
      .mockImplementationOnce(() => new Promise<ReadResult>(resolve => { deliver = resolve; }))
      .mockResolvedValue({ done: true, value: undefined });
    const cancel = vi.fn(() => Promise.resolve());
    const response = new Response(new ReadableStream<Uint8Array>(), { status: 503, headers: { "content-type": "application/json" } });
    if (!response.body) throw new Error("expected response body");
    vi.spyOn(response.body, "getReader").mockReturnValue({
      read,
      cancel,
      closed: Promise.resolve(undefined),
      releaseLock: () => { /* noop */ },
    });
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, refusalBodyReadMs: 20,
      fetchImpl: () => Promise.resolve(response) });
    const late = setTimeout(() => deliver?.({ done: false, value: new TextEncoder().encode(JSON.stringify({ error: "denied", what_to_do: hint })) }), 80);
    await expect(client.openFleetEvents(null)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(deliver).toBeDefined();
    await new Promise(resolve => setTimeout(resolve, 100));
    clearTimeout(late);
    expect(report).not.toHaveBeenCalled();
  });
  it("cancels a rejected event-stream response without reading it", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 401, headers: { "content-type": "text/event-stream" } });
    if (!response.body) throw new Error("expected response body");
    const getReader = vi.spyOn(response.body, "getReader");
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: () => Promise.resolve(response) });
    await expect(client.openFleetEvents(null)).resolves.toBeNull();
    expect(getReader).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });
  it("cancels an endless 200 JSON body within the default budget without reporting", async () => {
    const report = vi.fn();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 200, headers: { "content-type": "application/json" } });
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: () => Promise.resolve(response) });
    const result = await Promise.race([client.openFleetEvents(null), new Promise<"pending">(resolve => setTimeout(() => { resolve("pending"); }, 1_000))]);
    expect(result).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });
  it("accepts a complete guided JSON body exactly at the size limit", async () => {
    const report = vi.fn();
    const prefix = JSON.stringify({ error: "denied", what_to_do: "" });
    const body = JSON.stringify({ error: "denied", what_to_do: "x".repeat(65_536 - new TextEncoder().encode(prefix).byteLength) });
    expect(new TextEncoder().encode(body).byteLength).toBe(65_536);
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => Promise.resolve(new Response(body, { status: 503, headers: { "content-type": "application/json" } })) });
    await expect(client.openFleetEvents(null)).resolves.toBeNull();
    expect(report).toHaveBeenCalledOnce();
  });
  it("cancels an oversized JSON refusal without claiming a refusal", async () => {
    const report = vi.fn();
    const cancel = vi.fn();
    const stream: ReadableStream<Uint8Array> = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: "denied", what_to_do: "x".repeat(65_536) })));
    }, cancel });
    const response = new Response(stream, { status: 503, headers: { "content-type": "application/json" } });
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, refusalBodyReadMs: 1_000,
      fetchImpl: () => Promise.resolve(response) });
    const result = await Promise.race([client.openFleetEvents(null), new Promise<"pending">(resolve => setTimeout(() => { resolve("pending"); }, 100))]);
    expect(result).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });
});
