import { clockReading } from "./helpers/clock-reading.js";
import { nodeSlackSocketTime } from "../src/adapters/node-slack-socket-time.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
// Socket Mode liveness. On Build (10-09) a connection reported "connected" for an hour while Slack
// delivered nothing to it, and two button presses were lost. These tests drive the real socket
// loop with a fake socket, a fake ping channel and fake timers: a stale or silent connection is
// replaced, a healthy quiet one is not, Slack's refresh opens the replacement before the old
// connection goes, link_disabled stops the loop, and hello's connection count is kept.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { WsLike, ServerPing, SocketInboundHandle } from "../src/domain/gateway/slack/socket-inbound.js";
import { startTestSocketInbound as startSocketInbound } from "./helpers/slack-socket-port.js";
import { InboundRouter, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import { SeenStore, DeadLetterStore, InboundReceiptStore, type StateFsOps } from "../src/domain/gateway/slack/state-store.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

function memFs(): StateFsOps {
  const files: Map<string, string> = new Map();
  return {
    readFileIfPresent: (p: string) => files.get(p) ?? null,
    readFileSync: (p) => {
      const value = files.get(p);
      if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return value;
    },
    appendFileSync: (p, d) => { files.set(p, (files.get(p) ?? "") + d); },
    writeFileSync: (p, d) => files.set(p, d),
    rename: (from, to) => { files.set(to, files.get(from) ?? ""); files.delete(from); },
    mkdirp: () => { return; },
  };
}

interface FakeWs { ws: WsLike; sent: string[]; closed: boolean }
const message = (ws: FakeWs, data: unknown) => {
  if (!ws.ws.onmessage) throw new Error("Expected ws.onmessage handler");
  ws.ws.onmessage({ data: JSON.stringify(data) });
};
const closeSocket = (ws: FakeWs) => {
  if (!ws.ws.onclose) throw new Error("Expected ws.onclose handler");
  ws.ws.onclose();
};
const botEcho = (ts: string) => ({ envelope_id: `e-${ts}`, type: "events_api", payload: { event: { type: "message", bot_id: "B1", text: "ours", ts, channel: "C1" } } });

describe("Socket Mode liveness", () => {
  let sockets: FakeWs[];
  let pings: Set<(p: ServerPing) => void>;
  let receipts: InboundReceiptStore;
  let landed: number;
  let handle: SocketInboundHandle | undefined;
  /** apps.connections.open: held while a gate is set, failing while openFails is set. */
  let openGate: Promise<void> | null;
  let openFails: boolean;
  let openCalls: number;
  let router: InboundRouter;
  const openTransport = slackTransportFromFetch(async () => {
    openCalls += 1;
    if (openGate) await openGate;
    return new Response(JSON.stringify(openFails ? { ok: false, error: "temporary outage" } : { ok: true, url: "wss://fake-slack/ws" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const onServerPing = (fn: (p: ServerPing) => void) => {
    pings.add(fn);
    return () => { pings.delete(fn); };
  };
  const ping = (p: ServerPing = { kind: "unattributed" }) => { for (const fn of pings) fn(p); };

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    pings = new Set();
    landed = 0;
    openGate = null;
    openFails = false;
    openCalls = 0;
    const fsx = memFs();
    receipts = new InboundReceiptStore("/s/inbound-receipts.jsonl", fsx, clockReading(() => new Date()));
    router = new InboundRouter({
      queue: { createQitem: () => { landed += 1; return Promise.resolve(mintQitemId("qitem-x")); } },
      seen: new SeenStore("/s/seen.jsonl", fsx, clockReading(() => new Date())),
      deadLetter: new DeadLetterStore<SlackEvent>("/s/dead.jsonl", fsx, clockReading(() => new Date())),
      destination: "operator-agent@kernel",
      resolveSender: () => ({ admitted: true, source: "human-founder@external" }),
      log: () => { return; },
    });
    handle = startSocketInbound("xapp-EXAMPLE-fake", router, {
      transport: openTransport,
      time: { ...nodeSlackSocketTime, monotonicClock: { nowMs: () => performance.now() } },
      wsFactory: () => {
        const sent: string[] = [];
        const ws: WsLike = { send: (d) => sent.push(d), close: () => { fake.closed = true; }, onopen: null, onmessage: null, onclose: null, onerror: null };
        const fake: FakeWs = { sent, closed: false, ws };
        sockets.push(fake);
        return ws;
      },
      onServerPing,
      receipts,
      log: () => { return; },
    });
  });
  afterEach(() => { handle?.stop(); vi.useRealTimers(); });

  /** Let the loop create socket n, then open it. */
  async function openSocket(n: number): Promise<FakeWs> {
    await vi.waitFor(() => { expect(sockets.length).toBeGreaterThanOrEqual(n); });
    const socket = must(sockets[n - 1]);
    if (!socket.ws.onopen) throw new Error("Expected ws.onopen handler");
    socket.ws.onopen();
    return socket;
  }
  const replacements = () => receipts.readAll().filter((r) => r.status === "replace-requested");

  it("uses one injected clock and scheduler for socket liveness", async () => {
    must(handle).stop();
    sockets = [];
    let now = 1_600_000_000_000; // far from Vitest's wall clock
    const repeat = vi.fn((run: () => void, ms: number) => {
      const timer = setInterval(run, ms);
      return { cancel: () => { clearInterval(timer); }, unref: () => timer.unref() };
    });
    const defer = vi.fn((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      return { cancel: () => { clearTimeout(timer); }, unref: () => timer.unref() };
    });
    handle = startSocketInbound("xapp-EXAMPLE-fake", router, {
      transport: openTransport,
      receipts,
      wsFactory: () => {
        const sent: string[] = [];
        const ws: WsLike = { send: (d) => sent.push(d), close: () => { fake.closed = true; }, onopen: null, onmessage: null, onclose: null, onerror: null };
        const fake: FakeWs = { sent, closed: false, ws };
        sockets.push(fake);
        return ws;
      },
      onServerPing,
      time: { clock: { now: () => instantOf(new Date(now)) }, monotonicClock: { nowMs: () => now }, defer, repeat },
    });
    await openSocket(1);
    ping();
    expect(handle.status().lastServerPingAt).toBe(new Date(now).toISOString());
    expect(repeat).toHaveBeenCalledWith(expect.any(Function), 5_000);
    expect(defer).toHaveBeenCalledWith(expect.any(Function), 30_000);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sockets, "timer callbacks alone do not age an unchanged injected clock").toHaveLength(1);
    now += 40_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(replacements()).toEqual([expect.objectContaining({ reason: "no-server-pings" })]);
    await openSocket(2);
    ping();
    now += 40_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets, "the reconnect limit uses the same injected clock").toHaveLength(2);
    expect(handle.status().autoReconnectSuppressedUntil).toBe(new Date(1_600_000_040_000 + 5 * 60_000).toISOString());
  });

  it("replaces a connection whose server pings stop, opening the new one before closing the old", async () => {
    const first = await openSocket(1);
    for (let i = 0; i < 3; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000); // pings stopped
    expect(replacements()).toEqual([expect.objectContaining({ generation: 1, reason: "no-server-pings" })]);
    expect(first.closed, "the old connection stays until the new one opens").toBe(false);
    await openSocket(2);
    expect(first.closed).toBe(true);
    expect(must(handle).status()).toMatchObject({ state: "connected", generation: 2, lastAutoReconnect: { reason: "no-server-pings" } });
  });

  it("leaves a quiet connection alone: no pings yet means the ping rule never armed", async () => {
    await openSocket(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sockets).toHaveLength(1);
    expect(replacements()).toEqual([]);
  });

  it("keeps a connection whose pings continue, however quiet its events", async () => {
    await openSocket(1);
    for (let i = 0; i < 30; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    expect(sockets).toHaveLength(1);
  });

  it("after one echo, two of our posts without an echo mean events are missing: status says so and the connection is replaced", async () => {
    const first = await openSocket(1);
    must(handle).expectEcho("100.000001");
    message(first, botEcho("100.000001"));
    expect(must(handle).status().delivery).toBe("delivering");
    must(handle).expectEcho("100.000002");
    must(handle).expectEcho("100.000003");
    await vi.advanceTimersByTimeAsync(70_000);
    expect(must(handle).status()).toMatchObject({ delivery: "events-missing", unechoedPosts: 2 });
    expect(must(handle).status().eventsMissingSince).toBeDefined();
    expect(replacements()).toEqual([expect.objectContaining({ reason: "events-missing" })]);
    await openSocket(2);
    expect(must(handle).status()).toMatchObject({ delivery: "unknown", generation: 2 });
  });

  it("does not arm the echo rule on a connection that has never seen one of our posts come back", async () => {
    await openSocket(1);
    for (const ts of ["200.000001", "200.000002", "200.000003"]) must(handle).expectEcho(ts);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sockets).toHaveLength(1);
    expect(must(handle).status().delivery).toBe("unknown");
  });

  it("treats a single missing echo as a note, not a reconnect", async () => {
    const first = await openSocket(1);
    must(handle).expectEcho("300.000001");
    message(first, botEcho("300.000001"));
    must(handle).expectEcho("300.000002");
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(sockets).toHaveLength(1);
    expect(must(handle).status()).toMatchObject({ delivery: "delivering", unechoedPosts: 1 });
  });

  it("on Slack's refresh_requested opens the replacement first, and the old connection handles envelopes until Slack closes it", async () => {
    const first = await openSocket(1);
    message(first, { envelope_id: "d-1", type: "disconnect", reason: "refresh_requested" });
    await openSocket(2);
    expect(first.closed, "a refreshing connection drains instead of being closed").toBe(false);
    message(first, { envelope_id: "e-late", type: "events_api", payload: { event: { type: "message", user: "U1", text: "late", ts: "400.000001", channel: "C1" } } });
    await vi.advanceTimersByTimeAsync(10);
    expect(first.sent.some((s) => s.includes('"envelope_id":"e-late"'))).toBe(true);
    expect(landed).toBe(1);
    closeSocket(first);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets, "the old connection's close is the end of the refresh, not a reconnect").toHaveLength(2);
    expect(must(handle).status()).toMatchObject({ state: "connected", generation: 2 });
  });

  it("reports disconnected when the retired connection closes before its replacement opens", async () => {
    const first = await openSocket(1);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000);
    await vi.waitFor(() => { expect(sockets).toHaveLength(2); }); // the replacement is opening, not open
    expect(must(handle).status().state).toBe("connected"); // the old one is still up
    closeSocket(first);
    expect(must(handle).status().state, "no socket is open, so status must not say connected").toBe("disconnected");
  });

  it("counts an echo that arrives before the post's ts is registered", async () => {
    const first = await openSocket(1);
    must(handle).expectEcho("500.000001");
    message(first, botEcho("500.000001")); // armed
    message(first, botEcho("500.000002")); // this echo beats its registration
    must(handle).expectEcho("500.000002");
    must(handle).expectEcho("500.000003"); // only this one is really missing
    await vi.advanceTimersByTimeAsync(70_000);
    expect(sockets).toHaveLength(1);
    expect(must(handle).status()).toMatchObject({ delivery: "delivering", unechoedPosts: 1 });
  });

  it("an early echo forgives only the posts registered before it arrived", async () => {
    const first = await openSocket(1);
    message(first, botEcho("550.000001")); // the echo beats its registration
    await vi.advanceTimersByTimeAsync(1_000);
    must(handle).expectEcho("550.000002"); // posted after that echo arrived, and never echoed
    must(handle).expectEcho("550.000003");
    await vi.advanceTimersByTimeAsync(1_000);
    must(handle).expectEcho("550.000001"); // the early echo's own registration, late
    await vi.advanceTimersByTimeAsync(70_000);
    expect(must(handle).status().delivery).toBe("events-missing");
    expect(replacements()).toEqual([expect.objectContaining({ reason: "events-missing" })]);
  });

  it("still counts a post registered in the same millisecond as an echoed one as a miss", async () => {
    const first = await openSocket(1);
    must(handle).expectEcho("560.000001");
    must(handle).expectEcho("560.000002"); // the same millisecond (the clock is frozen), and never echoed
    must(handle).expectEcho("560.000003");
    message(first, botEcho("560.000001"));
    await vi.advanceTimersByTimeAsync(70_000);
    expect(must(handle).status().delivery).toBe("events-missing");
    expect(replacements()).toEqual([expect.objectContaining({ reason: "events-missing" })]);
  });

  it("still counts a post registered in the same millisecond as an early echo's arrival as a miss", async () => {
    const first = await openSocket(1);
    message(first, botEcho("570.000001")); // the echo beats its registration
    must(handle).expectEcho("570.000002"); // the same millisecond, after it arrived, and never echoed
    must(handle).expectEcho("570.000003");
    must(handle).expectEcho("570.000001"); // the early echo's own registration
    await vi.advanceTimersByTimeAsync(70_000);
    expect(must(handle).status().delivery).toBe("events-missing");
    expect(replacements()).toEqual([expect.objectContaining({ reason: "events-missing" })]);
  });

  it("does not credit an unnamed ping to either connection while a refresh overlaps them", async () => {
    const first = await openSocket(1);
    message(first, { envelope_id: "d-3", type: "disconnect", reason: "refresh_requested" });
    await openSocket(2);
    ping(); // could be the draining connection's
    expect(must(handle).status().lastServerPingAt).toBeUndefined();
    closeSocket(first);
    ping(); // one connection open: unambiguous
    expect(must(handle).status().lastServerPingAt).toBeDefined();
  });

  it("credits only the matching socket for an attributed ServerPing during a refresh overlap and unsubscribes on stop (F203)", async () => {
    const first = await openSocket(1);
    message(first, { envelope_id: "d-3b", type: "disconnect", reason: "refresh_requested" });
    const second = await openSocket(2);
    ping({ kind: "socket", socket: first.ws }); // draining connection only
    expect(must(handle).status().lastServerPingAt).toBeUndefined();
    ping({ kind: "socket", socket: second.ws }); // attributed to the current replacement socket
    expect(must(handle).status().lastServerPingAt).toBeDefined();
    expect(pings.size).toBe(1);
    must(handle).stop();
    expect(pings.size).toBe(0);
  });

  it("does not call our own draining connection another consumer after a refresh", async () => {
    const first = await openSocket(1);
    message(first, { envelope_id: "d-4", type: "disconnect", reason: "refresh_requested" });
    const second = await openSocket(2);
    message(second, { type: "hello", num_connections: 2 }); // ours: the new one and the draining one
    expect(must(handle).status()).toMatchObject({ numConnections: 2, otherConnections: 0 });
    message(second, { type: "hello", num_connections: 3 });
    expect(must(handle).status().otherConnections).toBe(1);
  });

  it("says a count above ours may be the connection a failure replacement just closed", async () => {
    await openSocket(1);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000); // pings stopped: a failure replacement
    const second = await openSocket(2); // the failed connection is closed as this one opens
    message(second, { type: "hello", num_connections: 2 }); // Slack may still count the closed one
    expect(must(handle).status()).toMatchObject({ numConnections: 2, otherConnections: 1, otherConnectionsMayBeOurs: true });
    await vi.advanceTimersByTimeAsync(15_000);
    message(second, { type: "hello", num_connections: 2 }); // well after the close
    expect(must(handle).status()).toMatchObject({ otherConnections: 1, otherConnectionsMayBeOurs: false });
  });

  it("does not arm the new connection with an echo the draining one received", async () => {
    const first = await openSocket(1);
    message(first, { envelope_id: "d-5", type: "disconnect", reason: "refresh_requested" });
    await openSocket(2);
    message(first, botEcho("600.000001")); // arrives on the draining connection, before registration
    must(handle).expectEcho("600.000001");
    must(handle).expectEcho("600.000002");
    must(handle).expectEcho("600.000003");
    await vi.advanceTimersByTimeAsync(70_000);
    expect(sockets, "the new connection never echoed, so its echo rule is not armed").toHaveLength(2);
    expect(must(handle).status().delivery).toBe("unknown");
  });

  it("abandons a replacement whose open is in flight when Slack reports link_disabled", async () => {
    const first = await openSocket(1);
    let release!: () => void;
    openGate = new Promise<void>((r) => { release = r; });
    message(first, { envelope_id: "d-6", type: "disconnect", reason: "refresh_requested" });
    await vi.waitFor(() => { expect(openCalls).toBe(2); }); // the replacement's open is waiting
    message(first, { envelope_id: "d-7", type: "disconnect", reason: "link_disabled" });
    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets, "no socket opens after Slack disabled Socket Mode").toHaveLength(1);
    expect(must(handle).status().delivery).toBe("socket-mode-disabled");
  });

  it("stops retrying a failed replacement open once Slack reports link_disabled", async () => {
    const first = await openSocket(1);
    openFails = true;
    message(first, { envelope_id: "d-8", type: "disconnect", reason: "refresh_requested" });
    await vi.waitFor(() => { expect(openCalls).toBeGreaterThanOrEqual(2); }); // failed; a retry is scheduled
    message(first, { envelope_id: "d-9", type: "disconnect", reason: "link_disabled" });
    const calls = openCalls;
    await vi.advanceTimersByTimeAsync(70_000);
    expect(openCalls, "no retry after the disable").toBe(calls);
  });

  it("only counts consecutive missing echoes: echo, miss, echo, miss does not replace", async () => {
    const first = await openSocket(1);
    must(handle).expectEcho("700.000001");
    message(first, botEcho("700.000001"));
    must(handle).expectEcho("700.000002"); // miss
    await vi.advanceTimersByTimeAsync(1_000);
    must(handle).expectEcho("700.000003");
    message(first, botEcho("700.000003")); // a later post came back: the earlier miss is forgiven
    must(handle).expectEcho("700.000004"); // miss
    await vi.advanceTimersByTimeAsync(70_000);
    expect(sockets).toHaveLength(1);
    expect(must(handle).status()).toMatchObject({ delivery: "delivering", unechoedPosts: 1 });
  });

  it("says when the five-minute limit holds an automatic reconnect back", async () => {
    await openSocket(1);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000); // first replacement: pings stopped
    await openSocket(2);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000); // stalls again inside five minutes
    expect(sockets).toHaveLength(2);
    expect(must(handle).status().autoReconnectSuppressedUntil).toBeDefined();
    expect(must(handle).status().delivery).toBe("no-server-pings");
  });

  it("clears the ping failure when pings resume on a connection the five-minute limit kept", async () => {
    await openSocket(1);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000); // first replacement: pings stopped
    await openSocket(2);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000); // stalls again inside five minutes: held back
    expect(must(handle).status().delivery).toBe("no-server-pings");
    ping(); // pings resume
    expect(must(handle).status().delivery).toBe("unknown");
    expect(must(handle).status().autoReconnectSuppressedUntil).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(2);
    expect(must(handle).status().delivery).toBe("unknown");
  });

  /** Two ping failures inside five minutes: the second replacement is held back on socket 2. */
  async function holdBackOnSecondSocket(): Promise<FakeWs> {
    await openSocket(1);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000);
    const second = await openSocket(2);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); }
    await vi.advanceTimersByTimeAsync(40_000);
    expect(must(handle).status().autoReconnectSuppressedUntil).toBeDefined();
    return second;
  }

  it("drops the held-back line once delivery recovers by an echo and then a ping", async () => {
    const second = await holdBackOnSecondSocket();
    must(handle).expectEcho("990.000001");
    message(second, botEcho("990.000001")); // the echo first: delivering
    ping(); // then a credited ping
    expect(must(handle).status().delivery).toBe("delivering");
    expect(must(handle).status().autoReconnectSuppressedUntil).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(must(handle).status().autoReconnectSuppressedUntil).toBeUndefined();
  });

  it("drops the held-back line when a plain reconnect opens a new connection", async () => {
    const second = await holdBackOnSecondSocket();
    closeSocket(second); // Slack closes it: an ordinary reconnect, not a replacement
    await vi.advanceTimersByTimeAsync(2_000); // the reconnect backoff
    await openSocket(3);
    expect(must(handle).status()).toMatchObject({ state: "connected", generation: 3 });
    expect(must(handle).status().autoReconnectSuppressedUntil).toBeUndefined();
  });

  it("stops reconnecting when Slack reports link_disabled, and says why", async () => {
    const first = await openSocket(1);
    message(first, { envelope_id: "d-2", type: "disconnect", reason: "link_disabled" });
    closeSocket(first);
    await must(handle).done;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(must(handle).status().delivery).toBe("socket-mode-disabled");
  });

  it("keeps saying Socket Mode is disabled while the open socket still echoes and then its pings stop", async () => {
    const first = await openSocket(1);
    for (let i = 0; i < 2; i++) { ping(); await vi.advanceTimersByTimeAsync(10_000); } // ping rule armed
    message(first, { envelope_id: "d-10", type: "disconnect", reason: "link_disabled" });
    must(handle).expectEcho("950.000001");
    message(first, botEcho("950.000001")); // an echo after the disable
    expect(must(handle).status().delivery).toBe("socket-mode-disabled");
    await vi.advanceTimersByTimeAsync(60_000); // and then the pings stop
    expect(must(handle).status().delivery).toBe("socket-mode-disabled");
    expect(replacements()).toEqual([]);
  });

  it("keeps hello's count of open connections and records it on the receipt", async () => {
    const first = await openSocket(1);
    message(first, { type: "hello", num_connections: 2 });
    await vi.advanceTimersByTimeAsync(10);
    expect(must(handle).status().numConnections).toBe(2);
    expect(must(handle).status().otherConnectionsMayBeOurs, "a loop's first connection follows a restart or re-enable").toBe(true);
    expect(receipts.readAll()).toEqual(expect.arrayContaining([expect.objectContaining({ status: "received", connections: 2 })]));
  });
});
