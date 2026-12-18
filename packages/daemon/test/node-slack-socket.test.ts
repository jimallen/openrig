import dc from "node:diagnostics_channel";
import { expect, it, vi } from "vitest";
import { createNodeSlackSocketPort } from "../src/adapters/node-slack-socket.js";
import type { ServerPing } from "../src/domain/gateway/slack/socket-inbound.js";
import { must } from "./helpers/must.js";

it("passes native WebSocket events and sends through the socket port", () => {
  class FakeWebSocket {
    static readonly instances: FakeWebSocket[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    readonly sent: string[] = [];
    readonly url: string;
    closed = false;
    constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this); }
    send(data: string) { this.sent.push(data); }
    close() { this.closed = true; }
  }
  vi.stubGlobal("WebSocket", FakeWebSocket);
  try {
    const port = createNodeSlackSocketPort();
    const socket = port.open("wss://fixture.invalid/socket");
    const native = must(FakeWebSocket.instances[0]);
    const messages: unknown[] = [];
    socket.onmessage = (event) => messages.push(event.data);
    native.onmessage?.({ data: "envelope" });
    socket.send("ack");
    socket.close();
    expect(native.url).toBe("wss://fixture.invalid/socket");
    expect(messages).toEqual(["envelope"]);
    expect(native.sent).toEqual(["ack"]);
    expect(native.closed).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("translates unnamed, attributed, and foreign undici pings into domain ServerPing events and unsubscribes idempotently", () => {
  class FakeWebSocket {
    static readonly instances: FakeWebSocket[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    readonly url: string;
    constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this); }
    send() { /* noop */ }
    close() { /* noop */ }
  }
  vi.stubGlobal("WebSocket", FakeWebSocket);
  try {
    const port = createNodeSlackSocketPort();
    const opened = port.open("wss://fixture.invalid/ping");
    const native = must(FakeWebSocket.instances[0]);
    const foreign = new FakeWebSocket("wss://foreign.invalid/other");
    const received: ServerPing[] = [];
    const channel = dc.channel("undici:websocket:ping");
    const unsubscribe = port.onServerPing((ping) => { received.push(ping); });
    try {
      channel.publish({ payload: Buffer.from("") });
      channel.publish({ websocket: native });
      channel.publish({ websocket: foreign });
      channel.publish({ websocket: "non-object" });
      expect(received).toEqual([
        { kind: "unattributed" },
        { kind: "socket", socket: opened },
      ]);
    } finally {
      unsubscribe();
      unsubscribe(); // idempotent
    }
    channel.publish({ payload: Buffer.from("") });
    channel.publish({ websocket: native });
    expect(received).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("forwards native WebSocket onclose events through the socket port (L555 M7b)", () => {
  class FakeWebSocket {
    static readonly instances: FakeWebSocket[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    readonly url: string;
    constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this); }
    send() { /* noop */ }
    close() { /* noop */ }
  }
  vi.stubGlobal("WebSocket", FakeWebSocket);
  try {
    const port = createNodeSlackSocketPort();
    const socket = port.open("wss://fixture.invalid/close");
    const native = must(FakeWebSocket.instances[0]);
    const closedEvents: unknown[] = [];
    socket.onclose = (event) => { closedEvents.push(event); };
    native.onclose?.({ code: 1000, reason: "normal" });
    expect(closedEvents).toEqual([{ code: 1000, reason: "normal" }]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("clears underlying native WebSocket handlers when socket handlers are set to null (L555 M7d)", () => {
  class FakeWebSocket {
    static readonly instances: FakeWebSocket[] = [];
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    readonly url: string;
    constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this); }
    send() { /* noop */ }
    close() { /* noop */ }
  }
  vi.stubGlobal("WebSocket", FakeWebSocket);
  try {
    const port = createNodeSlackSocketPort();
    const socket = port.open("wss://fixture.invalid/null-clear");
    const native = must(FakeWebSocket.instances[0]);
    socket.onopen = () => { /* attached */ };
    socket.onmessage = () => { /* attached */ };
    socket.onclose = () => { /* attached */ };
    socket.onerror = () => { /* attached */ };
    expect(native.onopen).not.toBeNull();
    expect(native.onmessage).not.toBeNull();
    expect(native.onclose).not.toBeNull();
    expect(native.onerror).not.toBeNull();

    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    expect(socket.onopen).toBeNull();
    expect(socket.onmessage).toBeNull();
    expect(socket.onclose).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(native.onopen).toBeNull();
    expect(native.onmessage).toBeNull();
    expect(native.onclose).toBeNull();
    expect(native.onerror).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
