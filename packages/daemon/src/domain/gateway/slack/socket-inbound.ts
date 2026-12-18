// S10 — the Socket Mode INBOUND service, in-daemon. The loop is the shipped relay runner's
// (moved verbatim from the CLI `rig slack inbound` action, which retires with the cutover):
// open the ws via apps.connections.open, FAST-ACK every envelope, route human messages through
// the InboundRouter, drain the dead-letter on connect + periodically (B1), reconnect with
// backoff. Amendment A1 (M1 §3): inbound rides the PLATFORM socket — this service — never a
// gateway↔connector wire.
//
// Cold-init receipts (dual-path class "inbound cold-init"): on every (re)connect the router's
// dead-letter set drains before new traffic matters, and a fresh boot picks up where the
// durable seen/dead-letter stores left off — no replay storm, no drop.
//
// Liveness: an open socket is not proof that Slack delivers events to it. A connection on Build
// stayed "connected" for an hour while Slack delivered nothing, and two button presses were
// lost. Two signals catch that, each armed only once this connection has shown it: server pings
// observed by the socket transport (what Slack's own Node client watches), and
// the echo of our own posts, which comes back as an event on a healthy connection. A failed
// signal replaces the connection: a new one opens first, then the old one goes.

import type { MonotonicClock } from "../../monotonic-clock.js";
import type { Clock, Instant } from "../../time-values.js";
import { openSocketConnection, type SlackTransport } from "./slack-api.js";
import { handleEnvelope, type InboundRouter, type SocketEnvelope } from "./inbound.js";
import type { InboundReceiptStore, InboundReceiptStatus } from "./state-store.js";

export interface WsLike {
  send(data: string): void;
  close(): void;
  onopen: ((this: unknown, ev?: unknown) => void) | null;
  onmessage: ((this: unknown, ev: { data: unknown }) => void) | null;
  onclose: ((this: unknown, ev?: unknown) => void) | null;
  onerror: ((this: unknown, ev?: unknown) => void) | null;
}

/** A server keepalive ping observed by the transport: attributed to one socket when the
 *  transport identifies it, or unattributed when the transport cannot distinguish sockets. */
export type ServerPing =
  | { readonly kind: "socket"; readonly socket: WsLike }
  | { readonly kind: "unattributed" };

/** Platform I/O for one Socket Mode loop; the domain owns when to open and observe it. */
export interface SlackSocketPort {
  open(url: string): WsLike;
  onServerPing(listener: (ping: ServerPing) => void): () => void;
}

/** One source of wall time and scheduled callbacks for a Socket Mode loop. */
export interface SocketInboundTimer {
  cancel(): void;
  unref(): void;
}

export interface SocketInboundTimePort {
  readonly clock: Clock;
  readonly monotonicClock: MonotonicClock;
  defer(run: () => void, ms: number): SocketInboundTimer;
  repeat(run: () => void, ms: number): SocketInboundTimer;
}

export interface SocketInboundDeps {
  /** HTTP to Slack (o9o.183: required; the domain holds no default; production wires src/adapters/slack-http-transport.ts). */
  transport: SlackTransport;
  /** Socket Mode I/O is supplied at the composition root. */
  socket: SlackSocketPort;
  /** Clock and timers share one source, supplied at the composition root. */
  time: SocketInboundTimePort;
  /** Test seam: run N reconnect cycles then stop (default: forever, until stop()). */
  inboundMaxConnects?: number | undefined;
  /** Dead-letter retry cadence WHILE the socket stays connected (default 5min). */
  retryIntervalMs?: number | undefined;
  /** How long a new socket may stay opening before it is abandoned and retried (default 30s). */
  openTimeoutMs?: number;
  /** Without a server ping for this long, once one has arrived, the connection is stale (default
   *  30s, the default of Slack's own Node client). */
  serverPingTimeoutMs?: number;
  /** A post of ours whose echo has not arrived after this long counts as missing (default 60s). */
  echoTimeoutMs?: number;
  /** Minimum gap between automatic replacements (default 5min). Slack's own refresh ignores it. */
  minAutoReplaceIntervalMs?: number;
  /** How often liveness is checked (default 5s). */
  livenessCheckMs?: number;
  receipts?: InboundReceiptStore;
  recovery?: { run(): Promise<void>; stop(): void } | undefined;
  log?: (msg: string) => void;
}

export interface SocketInboundHandle {
  /** Resolves when the loop ends (maxConnects reached or stop() called). */
  done: Promise<void>;
  stop(): void;
  status(): SocketInboundStatus;
  /** A message we just posted (its Slack ts): a healthy connection receives it back as an event. */
  expectEcho(messageTs: string): void;
}

/** Delivery health, kept apart from the socket state so "connected" is never the only word. */
export type SocketDelivery = "unknown" | "delivering" | "no-server-pings" | "events-missing" | "socket-mode-disabled";

export interface SocketInboundStatus {
  generation: number;
  reconnects: number;
  state: "connecting" | "connected" | "disconnected" | "stopped";
  connectedAt?: string;
  disconnectedAt?: string;
  lastEventAt?: string;
  lastEventTs?: string | undefined;
  lastDisposition?: InboundReceiptStatus;
  delivery?: SocketDelivery;
  lastServerPingAt?: string;
  /** The oldest of our posts still waiting for its echo, once two have gone missing. */
  eventsMissingSince?: string | undefined;
  unechoedPosts?: number;
  lastAutoReconnect?: { at: string; reason: string };
  /** An automatic replacement the 5-minute limit is holding back, until this time. */
  autoReconnectSuppressedUntil?: string | undefined;
  /** Slack's `hello` count of this app's open connections, ours included. */
  numConnections?: number;
  /** Connections in `numConnections` that are not open on our side: above 0 means another consumer. */
  otherConnections?: number;
  /** Those may be ours instead: Slack counted just after we closed a connection, or on this loop's
   *  first connection, which follows a restart or re-enable. */
  otherConnectionsMayBeOurs?: boolean;
}

interface Conn {
  ws: WsLike;
  generation: number;
  opened: boolean;
  closed: boolean;
  /** Replaced: closing it must not schedule a reconnect. */
  retired: boolean;
  retiredFor?: string;
  lastPingAt: number;
  pingArmed: boolean;
  echoArmed: boolean;
}

/** How long a connection Slack asked to refresh may keep draining before we close it ourselves. */
const REFRESH_DRAIN_MS = 30_000;
/** How long after we close a connection Slack's count may still include it. Whether Slack drops a
 *  closed connection from `num_connections` at once is not established. */
const JUST_CLOSED_MS = 10_000;

/** Start the Socket Mode loop (the shipped runner's exact shape, service-ified with a stop()). */
export function startSocketInbound(appToken: string, router: InboundRouter, deps: SocketInboundDeps): SocketInboundHandle {
  const time = deps.time;
  const ignoreLog = (): void => undefined;
  const log = deps.log ?? ignoreLog;
  const retryIntervalMs = deps.retryIntervalMs ?? 5 * 60 * 1000;
  const openTimeoutMs = deps.openTimeoutMs ?? 30_000;
  const serverPingTimeoutMs = deps.serverPingTimeoutMs ?? 30_000;
  const echoTimeoutMs = deps.echoTimeoutMs ?? 60_000;
  const minAutoReplaceIntervalMs = deps.minAutoReplaceIntervalMs ?? 5 * 60 * 1000;
  let connects = 0;
  let backoff = 1000;
  let stopped = false;
  let disabledBySlack = false;
  let replacing = false;
  let lastAutoReplaceAt: number | null = null;
  let lastClosedByUsAt: number | null = null;
  const conns: Set<Conn> = new Set();
  let current: Conn | undefined;
  /** Our posts waiting for their echo: Slack ts → when we posted it (monotonic for its age, wall
   *  for reporting eventsMissingSince) and its place in the order of registration (for which misses
   *  an echo forgives: several posts can register in the same millisecond). */
  const expected: Map<string, { atMono: number; atWallIso: Instant; seq: number }> = new Map();
  let registrations = 0;
  /** Event ts seen in the last few minutes, with the connection that received it and how many
   *  posts had registered when it arrived: an echo can arrive before the post's ts is
   *  registered, and it counts only for that connection. */
  const recentEvents: Map<string, { at: number; conn: Conn; seq: number }> = new Map();
  let pendingTimer: SocketInboundTimer | undefined;
  let openTimer: SocketInboundTimer | undefined;
  let retryTimer: SocketInboundTimer | undefined;
  const pendingFinish = (): void => undefined;
  let finish: () => void = pendingFinish;
  const status: SocketInboundStatus = { generation: 0, reconnects: 0, state: "disconnected", delivery: "unknown" };
  const monoNowMs = (): number => time.monotonicClock.nowMs();
  const wallNowMs = (): number => Date.parse(time.clock.now());
  const stamp = (): Instant => time.clock.now();
  const cancelTimer = (timer: SocketInboundTimer | undefined): void => { timer?.cancel(); };
  const unref = (timer: SocketInboundTimer): void => { timer.unref(); };
  /** While a replacement is opening, the old connection may still be up: status follows it. */
  const oldStillOpen = (): boolean => replacing && !!current && !current.closed;
  /** A post of ours came back on `conn`. On the current connection it is delivering, and misses
   *  registered up to `throughSeq` end the failure episode, so only consecutive misses count. An
   *  echo the draining old connection received says nothing about the current one. Once Slack
   *  disables Socket Mode, status keeps saying so. */
  const echoed = (conn: Conn, throughSeq: number): void => {
    conn.echoArmed = true;
    if (conn !== current || disabledBySlack) return;
    for (const [ts, post] of expected) if (post.seq <= throughSeq) expected.delete(ts);
    status.delivery = "delivering";
    status.eventsMissingSince = undefined;
    // Delivery recovered, so a held-back reconnect is no longer pending. If pings are still
    // stale, the next liveness check holds it back again and says so.
    status.autoReconnectSuppressedUntil = undefined;
  };
  const receipt = (entry: Parameters<InboundReceiptStore["append"]>[0]): void => {
    try {
      deps.receipts?.append(entry);
    } catch (error) {
      // Observability must never become the reason an already-ACKed human message is lost.
      log(`inbound receipt write failed (${entry.status}): ${(error as Error).message}`);
    }
  };

  const retryDeadLetters = (): void => {
    if (stopped) return;
    void deps.recovery?.run().catch(() => { log("channel recovery failed; checkpoint retained"); });
    void router.retryDeadLetters().catch((error: unknown) => {
      log(`dead-letter retry failed: ${(error as Error).message}`);
    });
  };

  // A ping proves an open connection alive. An unattributed ping credits a connection only
  // when it is the sole open socket; while two overlap during refresh, it could belong to the
  // draining one. An attributed ping credits only its matching socket.
  const onPing = (ping: ServerPing): void => {
    const nowIso = time.clock.now();
    const nowMono = monoNowMs();
    const open = [...conns].filter((conn) => !conn.closed && conn.opened);
    for (const conn of open) {
      if (ping.kind === "socket" ? ping.socket !== conn.ws : open.length !== 1) continue;
      conn.lastPingAt = nowMono;
      conn.pingArmed = true;
      if (conn !== current) continue;
      status.lastServerPingAt = nowIso;
      // Pings resumed on a connection whose replacement the five-minute limit held back: the ping
      // failure and the held-back reconnect are over. Delivery is unconfirmed until the next echo,
      // and events-missing, which a ping does not answer, stays.
      if (status.delivery === "no-server-pings") {
        status.delivery = "unknown";
        status.autoReconnectSuppressedUntil = undefined;
      }
    }
  };
  const stopPings = deps.socket.onServerPing(onPing);
  let pingsStopped = false;
  const unsubscribePings = (): void => {
    if (pingsStopped) return;
    pingsStopped = true;
    stopPings();
  };

  let connectRef: (() => void) | undefined;
  /** Open a replacement first, then let the old connection go: Slack may hand a payload to any
   *  open connection, so the old one keeps handling until it closes. */
  const replace = (reason: string, slackRequested = false): void => {
    if (stopped || disabledBySlack || replacing || !current) return;
    const nowMono = monoNowMs();
    if (!slackRequested && lastAutoReplaceAt !== null && nowMono - lastAutoReplaceAt < minAutoReplaceIntervalMs) {
      const remainingMs = minAutoReplaceIntervalMs - (nowMono - lastAutoReplaceAt);
      const until = new Date(wallNowMs() + remainingMs).toISOString();
      if (status.autoReconnectSuppressedUntil !== until) log(`automatic reconnect (${reason}) held back until ${until}: at most one per ${String(minAutoReplaceIntervalMs / 60_000)} min`);
      status.autoReconnectSuppressedUntil = until;
      return;
    }
    if (!slackRequested) lastAutoReplaceAt = nowMono;
    status.autoReconnectSuppressedUntil = undefined;
    replacing = true;
    current.retired = true;
    current.retiredFor = reason;
    expected.clear();
    status.lastAutoReconnect = { at: stamp(), reason };
    log(`replacing the socket (${reason}): opening a new connection before the old one goes`);
    receipt({ generation: current.generation, status: "replace-requested", reason });
    connectRef?.(); // the timer-safe entry: a throwing socket factory is logged and retried, never an unhandled rejection
  };

  const livenessTimer = time.repeat(() => {
    const conn = current;
    if (stopped || disabledBySlack || !conn || conn.closed || !conn.opened || conn.retired) return;
    const nowMono = monoNowMs();
    if (conn.pingArmed && nowMono - conn.lastPingAt > serverPingTimeoutMs) {
      status.delivery = "no-server-pings";
      replace("no-server-pings");
      return;
    }
    for (const [ts, post] of expected) if (nowMono - post.atMono > 10 * echoTimeoutMs) expected.delete(ts); // bound the map
    const overdue = [...expected.values()]
      .filter((post) => nowMono - post.atMono > echoTimeoutMs)
      .sort((a, b) => a.atMono - b.atMono);
    status.unechoedPosts = overdue.length;
    const earliestOverdue = overdue[0];
    if (conn.echoArmed && overdue.length >= 2 && earliestOverdue !== undefined) {
      status.delivery = "events-missing";
      status.eventsMissingSince = earliestOverdue.atWallIso;
      replace("events-missing");
    }
  }, deps.livenessCheckMs ?? 5_000);
  unref(livenessTimer);

  const closeConn = (conn: Conn): void => {
    conn.ws.onopen = conn.ws.onmessage = conn.ws.onclose = conn.ws.onerror = null;
    conn.closed = true;
    conns.delete(conn);
    lastClosedByUsAt = monoNowMs();
    try {
      conn.ws.close();
    } catch {
      /* ignore */
    }
  };

  const done: Promise<void> = new Promise((resolveDone) => {
    const resolve = (): void => {
      cancelTimer(livenessTimer);
      unsubscribePings();
      resolveDone();
    };
    finish = resolve;
    // workspaces-8w5l: `connect` is async and a timer ignores what it returns: a rejection (a socket factory that throws, a receipt that throws) would be
    // unhandled and end the daemon. It is logged and retried on the same backoff as a failed open.
    const connectFromTimer = (): void => {
      connect().catch((error: unknown) => {
        log(`connect threw: ${error instanceof Error ? error.message : String(error)}; reconnect in ${String(backoff)}ms`);
        if (stopped || disabledBySlack) { resolve(); return; }
        if (deps.inboundMaxConnects && connects >= deps.inboundMaxConnects) { resolve(); return; }
        pendingTimer = time.defer(connectFromTimer, backoff);
        backoff = Math.min(backoff * 2, 60000);
      });
    };
    const isStopped = (): boolean => stopped;
    const isDisabledBySlack = (): boolean => disabledBySlack;
    const connect = async (): Promise<void> => {
      if (isStopped() || isDisabledBySlack()) { resolve(); return; }
      connects++;
      status.generation = connects;
      status.reconnects = Math.max(0, connects - 1);
      if (!oldStillOpen()) status.state = "connecting";
      receipt({ generation: connects, status: "connect-attempt" });
      const open = await openSocketConnection(appToken, deps.transport);
      // Slack may have disabled Socket Mode while the open was in flight.
      if (isStopped() || isDisabledBySlack()) { resolve(); return; }
      if (!open.ok || !open.url) {
        log(typeof open.error === "string" ? `connect failed: ${open.error}`
          : open.ok ? "connect failed: response did not contain a URL" : "connect failed without a reported reason");
        if (!oldStillOpen()) {
          status.state = "disconnected";
          status.disconnectedAt = stamp();
        }
        receipt({ generation: connects, status: "connect-failed", reason: "connection-open-failed" });
        if (isDisabledBySlack() || (deps.inboundMaxConnects && connects >= deps.inboundMaxConnects)) { resolve(); return; }
        pendingTimer = time.defer(connectFromTimer, backoff);
        backoff = Math.min(backoff * 2, 60000);
        return;
      }
      const ws = deps.socket.open(open.url);
      const conn: Conn = { ws, generation: connects, opened: false, closed: false, retired: false, lastPingAt: 0, pingArmed: false, echoArmed: false };
      conns.add(conn);
      // Until the socket opens, onclose cannot be relied on to drive the reconnect: Node's
      // WebSocket (undici 6) fires onerror but never onclose when the handshake fails
      // (refused, reset, or its own 300s headers timeout), and an upgrade that is never
      // answered fires nothing at all. Either way the loop would stay "connecting" forever.
      // So a failure or timeout before onopen detaches the socket and schedules the retry here.
      const abandon = (reason: "socket-open-error" | "socket-open-timeout"): void => {
        cancelTimer(openTimer);
        openTimer = undefined;
        if (stopped) return;
        closeConn(conn);
        log(`socket did not open (${reason}); reconnect in ${String(backoff)}ms`);
        if (!oldStillOpen()) {
          status.state = "disconnected";
          status.disconnectedAt = stamp();
        }
        receipt({ generation: conn.generation, status: "connect-failed", reason });
        if (disabledBySlack || (deps.inboundMaxConnects && connects >= deps.inboundMaxConnects)) { resolve(); return; }
        pendingTimer = time.defer(connectFromTimer, backoff);
        backoff = Math.min(backoff * 2, 60000);
      };
      openTimer = time.defer(() => { abandon("socket-open-timeout"); }, openTimeoutMs);
      ws.onopen = () => {
        conn.opened = true;
        cancelTimer(openTimer);
        openTimer = undefined;
        if (stopped) return;
        if (disabledBySlack) { closeConn(conn); return; } // opened after Slack disabled Socket Mode
        backoff = 1000;
        log("socket connected");
        const previous = current;
        current = conn;
        replacing = false;
        status.state = "connected";
        status.connectedAt = stamp();
        status.delivery = "unknown";
        status.eventsMissingSince = undefined;
        status.unechoedPosts = 0;
        status.autoReconnectSuppressedUntil = undefined; // a new connection: nothing is held back for it
        receipt({ generation: conn.generation, status: "connected" });
        // A connection replaced for a failed signal is presumed broken: close it now. One Slack
        // asked to refresh stays open so it drains what it is handed, until Slack closes it.
        if (previous && previous !== conn && previous.retired && !previous.closed) {
          if (previous.retiredFor === "refresh_requested" || previous.retiredFor === "warning") {
            const drain = time.defer(() => { if (!previous.closed) closeConn(previous); }, REFRESH_DRAIN_MS);
            unref(drain);
          } else closeConn(previous);
        }
        retryDeadLetters(); // drain on connect (cold-init)…
        // …AND periodically WHILE connected (B1: recovery after a queue outage
        // must not wait for the next Slack reconnect). Cleared on close.
        if (retryTimer) cancelTimer(retryTimer);
        retryTimer = time.repeat(retryDeadLetters, retryIntervalMs);
        unref(retryTimer);
      };
      ws.onmessage = (m) => {
        if (conn.closed) return;
        let env: SocketEnvelope;
        try {
          env = JSON.parse(String(m.data)) as SocketEnvelope;
        } catch {
          return;
        }
        const ev = env.payload?.event;
        status.lastEventAt = stamp();
        status.lastEventTs = ev?.ts;
        const helloCount = env.type === "hello" ? (env as { num_connections?: unknown }).num_connections : undefined;
        if (typeof helloCount === "number") {
          // During a refresh our own draining connection is still open, and Slack counts it. One we
          // closed moments ago (a failure replacement closes the old one as the new one opens), or
          // the one a restart or re-enable just closed, may still be counted too.
          const ours = [...conns].filter((c) => c.opened && !c.closed).length;
          status.numConnections = helloCount;
          status.otherConnections = Math.max(0, helloCount - ours);
          status.otherConnectionsMayBeOurs = status.otherConnections > 0 &&
            (conn.generation === 1 || (lastClosedByUsAt !== null && monoNowMs() - lastClosedByUsAt <= JUST_CLOSED_MS));
          if (status.otherConnections > 0) {
            log(`Slack reports ${String(helloCount)} open connections for this app, ${String(ours)} of them ours; ${status.otherConnectionsMayBeOurs
              ? "the rest may be a connection of ours closed moments ago, or another consumer"
              : "another consumer may be taking events"}`);
          }
        }
        if (env.type === "disconnect") {
          if (env.reason === "link_disabled") {
            disabledBySlack = true;
            status.delivery = "socket-mode-disabled";
            log("Slack disabled Socket Mode for this app (link_disabled); not reconnecting");
            // Abandon a retry or a replacement already in flight: the timers and sockets this loop owns.
            if (pendingTimer) cancelTimer(pendingTimer);
            if (openTimer) cancelTimer(openTimer);
            for (const other of [...conns]) if (!other.opened) closeConn(other);
          } else if (conn === current && (env.reason === "warning" || env.reason === "refresh_requested")) {
            replace(env.reason, true);
          }
        }
        if (ev?.ts) {
          const nowMono = monoNowMs();
          recentEvents.set(ev.ts, { at: nowMono, conn, seq: registrations });
          for (const [ts, seen] of recentEvents) if (nowMono - seen.at > 5 * 60_000) recentEvents.delete(ts);
          const post = expected.get(ev.ts);
          if (post !== undefined) {
            expected.delete(ev.ts);
            echoed(conn, post.seq);
          }
        }
        void handleEnvelope(
          env,
          () => { if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id })); },
          router,
          log,
          () => { receipt({
            generation: conn.generation,
            status: "received",
            envelopeId: env.envelope_id,
            eventTs: ev?.ts,
            channel: ev?.channel,
            ...(typeof helloCount === "number" ? { connections: helloCount } : {}),
          }); },
        )
          .then((disposition) => {
            status.lastDisposition = disposition.status;
            receipt({
              generation: conn.generation,
              status: disposition.status,
              envelopeId: env.envelope_id,
              eventTs: ev?.ts,
              channel: ev?.channel,
              reason: disposition.reason,
            });
          })
          .catch((error: unknown) => {
            status.lastDisposition = "handler-failed";
            receipt({
              generation: conn.generation,
              status: "handler-failed",
              envelopeId: env.envelope_id,
              eventTs: ev?.ts,
              channel: ev?.channel,
              reason: "handler-threw",
            });
            log(`inbound handler failed ts=${ev?.ts ?? "-"}: ${(error as Error).message}`);
          });
      };
      ws.onclose = () => {
        conn.closed = true;
        conns.delete(conn);
        receipt({ generation: conn.generation, status: "disconnected" });
        // A retired connection's close is the expected end of a replacement: nothing to reconnect.
        // If its replacement has not opened yet, no socket is up, and status must say so.
        if (conn.retired && conn === current) {
          if (retryTimer) cancelTimer(retryTimer);
          status.state = "disconnected";
          status.disconnectedAt = stamp();
        }
        if (conn.retired || conn !== current) return;
        cancelTimer(openTimer);
        openTimer = undefined;
        if (retryTimer) cancelTimer(retryTimer);
        status.state = stopped ? "stopped" : "disconnected";
        status.disconnectedAt = stamp();
        if (stopped) { resolve(); return; }
        if (disabledBySlack) { resolve(); return; }
        log(`socket closed; reconnect in ${String(backoff)}ms`);
        if (deps.inboundMaxConnects && connects >= deps.inboundMaxConnects) { resolve(); return; }
        pendingTimer = time.defer(connectFromTimer, backoff);
        backoff = Math.min(backoff * 2, 60000);
      };
      ws.onerror = () => {
        if (!conn.opened) { abandon("socket-open-error"); return; }
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      };
    };
    connectRef = connectFromTimer;
    connectFromTimer();
  });

  return {
    done,
    stop: () => {
      stopped = true;
      deps.recovery?.stop();
      if (retryTimer) cancelTimer(retryTimer);
      cancelTimer(livenessTimer);
      unsubscribePings();
      status.state = "stopped";
      if (pendingTimer) cancelTimer(pendingTimer);
      if (openTimer) cancelTimer(openTimer);
      for (const conn of [...conns]) {
        try { conn.ws.close(); } catch { /* best-effort */ }
      }
      finish(); // A canceled backoff has no future connect/close callback to settle done.
    },
    status: () => ({ ...status }),
    expectEcho: (messageTs: string) => {
      if (stopped || !/^\d+\.\d+$/.test(messageTs)) return;
      const early = recentEvents.get(messageTs);
      // The echo beat the registration: it counts for the connection that received it, and
      // forgives only posts registered before it arrived, not ones registered since.
      if (early) { echoed(early.conn, early.seq); return; }
      expected.set(messageTs, { atMono: monoNowMs(), atWallIso: stamp(), seq: ++registrations });
    },
  };
}
