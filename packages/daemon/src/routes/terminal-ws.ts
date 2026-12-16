import type { Hono } from "hono";
import { HcAttach, type HcAttachOpener } from "../adapters/hc-attach.js";
import type { HcCapture } from "../adapters/hc-capture.js";
import type { HcClient } from "../adapters/hc-client.js";
import { HcInput } from "../adapters/hc-input.js";
import { HcViewer, type SizeSource } from "../adapters/hc-viewer.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { SeatDeliveryGuard } from "../domain/seat-delivery-guard.js";
import { sessionName as mintSessionName } from "../domain/session-name.js";
import {
  TerminalBrokerRegistry,
  type BrokerTmux,
  type TerminalSessionBroker,
  type TerminalSubscriber,
} from "../terminal/TerminalSessionBroker.js";

const MAX_EARLY_TERMINAL_FRAMES = 32;
const MAX_EARLY_TERMINAL_FRAME_BYTES = 256 * 1024;

/**
 * What the live terminal needs to watch seats on herdr-core. Startup injects it (the route builds nothing from the environment):
 * the one client the daemon uses for every other call, and the delivery guard if the daemon has one. The rest is for tests.
 */
// Wire names are known; their values stay unknown until validated.
type TerminalInputRecord = Record<string, unknown> & Partial<Record<"type" | "keys" | "text" | "offset", unknown>>;

export interface HcTerminalDeps {
  client: HcClient;
  /** The adapter's delivery guard: a person's typing is marked as human input, and takes the seat's input lease. */
  guard?: Pick<SeatDeliveryGuard, "input" | "checkInput" | "humanInput">;
  opener?: HcAttachOpener;
  sizes?: SizeSource;
  capture?: Pick<HcCapture, "capturePaneContent">;
}

/**
 * The viewer behind the route. A person's keys and pasted text go in with `blocked: "allow"`: someone at the broker may answer
 * a dialog the program is blocked on, which a delivery refuses by default (hc-input.ts, BlockedPolicy). An observer's own keystrokes
 * are dropped by the core, so input does not ride the attach.
 */
export function createHcTerminalViewer(deps: HcTerminalDeps): HcViewer {
  const opener = deps.opener ?? new HcAttach(deps.client.socketPath);
  const input = new HcInput(deps.client, opener, deps.guard ? { guard: deps.guard } : {});
  const { guard } = deps;
  return new HcViewer({
    client: deps.client,
    opener,
    ...(deps.sizes ? { sizes: deps.sizes } : {}),
    ...(deps.capture ? { capture: deps.capture } : {}),
    input: {
      keys: (name, keys) => input.sendKeys(name, keys, undefined, { blocked: "allow" }),
      paste: (name, text) => input.sendText(name, text, undefined, { blocked: "allow" }),
      ...(guard ? { humanInput: <T>(name: string, fn: () => Promise<T>) => guard.humanInput(name, fn) } : {}),
    },
  });
}

/**
 * The terminal's size, to the socket. A terminal on herdr-core has no fixed geometry: the viewer is an observer and follows the size
 * of the terminal, and a client that draws at another size draws a wrong screen. It is a JSON text frame told before the first byte
 * of a paint and whenever the size changes; the UI (FocusedTerminal.tsx) recognises it whole. Terminal output is never JSON
 * of this shape, and a program that prints it can only resize its own view.
 */
export function terminalSizeFrame(cols: number, rows: number): string {
  return JSON.stringify({ type: "size", cols, rows });
}

export function registerTerminalWs(
  app: Hono,
  upgradeWebSocket: typeof import("@hono/node-server").upgradeWebSocket,
  opts: { livenessIntervalMs?: number; hc?: HcTerminalDeps },
): void {

  // Browsers hide a refused WebSocket upgrade as close 1006. This check passes the same /api gates as the upgrade (the browser boundary
  // and the peer-trust gate, workspaces-06u5) and returns only their accept/refuse result; it never opens or attaches a terminal.
  app.get("/api/terminal-auth-check", (c) => c.body(null, 204));

  // One daemon-owned broker registry shared across every WebSocket connection,
  // created lazily from the first connection's tmux adapter (a daemon
  // singleton). This is what makes many viewers of one seat share ONE pipe and
  // a fanned-out stream instead of fighting over per-connection pipes.
  // With `hc` injected the registry is built once, here, from an HcViewer: no tmux adapter is read from the request.
  let registry: TerminalBrokerRegistry | null = opts.hc
    ? new TerminalBrokerRegistry(createHcTerminalViewer(opts.hc), { livenessMs: opts.livenessIntervalMs })
    : null;
  const getRegistry = (tmux: BrokerTmux | null): TerminalBrokerRegistry => {
    if (registry) return registry;
    if (!tmux) throw new Error("no terminal host");
    registry = new TerminalBrokerRegistry(tmux, { livenessMs: opts.livenessIntervalMs });
    return registry;
  };

  app.get(
    "/api/terminal/:sessionName",
    upgradeWebSocket((c) => {
      const sessionName = mintSessionName(c.req.param("sessionName") ?? "");
      let broker: TerminalSessionBroker | null = null;
      let subscriber: TerminalSubscriber | null = null;
      // The WebSocket can close DURING the async attach (before the broker
      // reference resolves). Without this flag, onClose would find broker===null
      // and skip detach, leaving a phantom subscriber + a leaked pipe once attach
      // finally resolves. The flag lets onOpen re-detach after the fact.
      let closed = false;
      // A client is allowed to send the moment its ws.onopen fires (the CHAT
      // initialText frame does exactly that — OPR.0.4.4.20 delta-C), which can
      // land here while onOpen is still awaiting attach. Buffer those frames and
      // drain them once the broker resolves; dropping them loses the one
      // pre-populated CHAT frame every time attach is slower than the client.
      const earlyFrames: string[] = [];
      let earlyFrameBytes = 0;

      const handleFrame = async (data: string): Promise<void> => {
        if (!broker) return;
        try {
          const msg: TerminalInputRecord = JSON.parse(data) as Record<string, unknown>;
          if (msg.type === "keys" && Array.isArray(msg.keys)) {
            await broker.input({ type: "keys", keys: msg.keys as string[] });
          } else if (msg.type === "text" && typeof msg.text === "string") {
            await broker.input({ type: "text", text: msg.text });
          } else if (msg.type === "scroll" && typeof msg.offset === "number") {
            // OPR.0.4.0.39: per-subscriber scroll-back (tmux capture-pane window).
            // offset = lines above the live bottom; 0 = live. Per-connection so each
            // viewer scrolls independently (read-only on the shared pane).
            if (subscriber) await broker.scroll(subscriber, msg.offset);
          }
          // FR-7: there is intentionally NO resize branch. The broker owns the
          // fixed canonical geometry; a client-driven resize is ignored so
          // multiple viewers cannot shrink the shared pane.
        } catch { /* ignore malformed frames */ }
      };

      return {
        onOpen(_evt, ws) {
          void (async () => {
            const tmux = opts.hc ? null : c.get("tmuxAdapter");
            if (!opts.hc && !tmux) { ws.close(1011, "tmux adapter unavailable"); return; }
            // Adapt the WebSocket to a broker subscriber. The broker owns the pipe,
            // the seed, the fanout, honest session-death close, and cleanup.
            const sub: TerminalSubscriber = {
              send: (data: string) => { try { ws.send(data); } catch { /* closed socket */ } },
              close: (code: number, reason: string) => { try { ws.close(code, reason); } catch { /* already closed */ } },
              // Only a stream host (herdr-core) calls this; the tmux host pins 90x27 and never does.
              size: (cols: number, rows: number) => { try { ws.send(terminalSizeFrame(cols, rows)); } catch { /* closed socket */ } },
            };
            subscriber = sub;
            let b: TerminalSessionBroker;
            const asBrokerTmux = (adapter: TmuxAdapter): BrokerTmux => ({
              ...(typeof adapter.humanInput === "function" ? { humanInput: <T>(name: string, fn: () => Promise<T>) => adapter.humanInput(name, fn) } : {}),
              hasSession: (name) => adapter.hasSession(name),
              setWindowOption: (name, option, value) => adapter.setWindowOption(name, option, value),
              resizeWindow: (name, cols, rows) => adapter.resizeWindow(name, cols, rows),
              startPipePane: (name, outputPath) => adapter.startPipePane(mintSessionName(name), outputPath),
              stopPipePane: (name) => adapter.stopPipePane(mintSessionName(name)),
              sendKeys: (name, keys) => adapter.sendKeys(name, keys),
              sendText: adapter.sendText.bind(adapter),
              capturePaneScreen: (name) => adapter.capturePaneScreen(name),
              getPaneCursorPosition: (name) => adapter.getPaneCursorPosition(name),
              capturePaneContent: (name, lines) => adapter.capturePaneContent(name, lines),
            });
            try {
              b = await getRegistry(tmux ? asBrokerTmux(tmux) : null).attach(sessionName, sub);
            } catch {
              // The WebSocket adapter does not await onOpen. Contain attach failures
              // here; the registry disposes the failed broker before rejecting.
              closed = true;
              earlyFrames.length = 0;
              earlyFrameBytes = 0;
              subscriber = null;
              sub.close(1011, "terminal attach failed");
              return;
            }
            broker = b;
            const isClosed = (): boolean => closed;
            // If the socket closed while attach was in flight, detach now so the
            // broker does not retain a dead subscriber (detach is idempotent).
            if (isClosed()) { b.detach(sub); return; }
            // Drain any frames that arrived while attach was in flight, in order.
            while (!isClosed()) {
              const next = earlyFrames.shift();
              if (next === undefined) break;
              earlyFrameBytes -= Buffer.byteLength(next, "utf8");
              await handleFrame(next);
            }
          })();
        },

        onMessage(evt: { data: unknown }, ws) {
          if (closed) return;
          const data = typeof evt.data === "string" ? evt.data : "";
          if (!data) return;
          if (!broker) {
            const bytes = Buffer.byteLength(data, "utf8");
            if (
              earlyFrames.length >= MAX_EARLY_TERMINAL_FRAMES
              || earlyFrameBytes + bytes > MAX_EARLY_TERMINAL_FRAME_BYTES
            ) {
              closed = true;
              try { ws.close(1009, "terminal input before ready exceeded buffer limit"); } catch { /* already closed */ }
              return;
            }
            earlyFrames.push(data);
            earlyFrameBytes += bytes;
            return;
          }
          void handleFrame(data);
        },

        onClose() {
          closed = true;
          if (broker && subscriber) {
            broker.detach(subscriber);
          }
        },
      };
    }),
  );
}
