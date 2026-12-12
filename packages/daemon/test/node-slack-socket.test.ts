import dc from "node:diagnostics_channel";
import { expect, it, vi } from "vitest";
import { createNodeSlackSocketPort } from "../src/adapters/node-slack-socket.js";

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
    const native = FakeWebSocket.instances[0]!;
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

it("subscribes and unsubscribes to the undici server-ping channel", () => {
  const port = createNodeSlackSocketPort();
  const received: unknown[] = [];
  const onPing = (message: unknown) => { received.push(message); };
  const channel = dc.channel("undici:websocket:ping");
  port.pings.subscribe(onPing);
  try {
    channel.publish({ fixture: 1 });
    expect(received).toEqual([{ fixture: 1 }]);
  } finally {
    port.pings.unsubscribe(onPing);
  }
  channel.publish({ fixture: 2 });
  expect(received).toEqual([{ fixture: 1 }]);
});
