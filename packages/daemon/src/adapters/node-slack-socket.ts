import dc from "node:diagnostics_channel";
import type { ServerPing, SlackSocketPort, WsLike } from "../domain/gateway/slack/socket-inbound.js";

const PING_CHANNEL = "undici:websocket:ping";

function extractUndiciPingSocket(message: unknown): { readonly named: boolean; readonly socket: object | null } {
  if (typeof message !== "object" || message === null || !("websocket" in message)) {
    return { named: false, socket: null };
  }
  const raw = message.websocket;
  if (raw === undefined) {
    return { named: false, socket: null };
  }
  return { named: true, socket: typeof raw === "object" && raw !== null ? raw : null };
}

function wrapWebSocket(ws: WebSocket): WsLike {
  let onopen: WsLike["onopen"] = null;
  let onmessage: WsLike["onmessage"] = null;
  let onclose: WsLike["onclose"] = null;
  let onerror: WsLike["onerror"] = null;
  return {
    send: (data: string) => { ws.send(data); },
    close: () => { ws.close(); },
    get onopen() { return onopen; },
    set onopen(fn) { onopen = fn; ws.onopen = fn ? (ev) => { fn(ev); } : null; },
    get onmessage() { return onmessage; },
    set onmessage(fn) { onmessage = fn; ws.onmessage = fn ? (ev) => { fn({ data: ev.data }); } : null; },
    get onclose() { return onclose; },
    set onclose(fn) { onclose = fn; ws.onclose = fn ? (ev) => { fn(ev); } : null; },
    get onerror() { return onerror; },
    set onerror(fn) { onerror = fn; ws.onerror = fn ? (ev) => { fn(ev); } : null; },
  };
}

/** Node's Socket Mode transport, assembled once for each gateway at startup. */
export function createNodeSlackSocketPort(): SlackSocketPort {
  const socketsByNative: WeakMap<object, WsLike> = new WeakMap();
  return {
    open: (url) => {
      const native = new globalThis.WebSocket(url);
      const wrapped = wrapWebSocket(native);
      socketsByNative.set(native, wrapped);
      return wrapped;
    },
    onServerPing: (listener: (ping: ServerPing) => void) => {
      const onRawPing = (message: unknown): void => {
        const extracted = extractUndiciPingSocket(message);
        if (!extracted.named) {
          listener({ kind: "unattributed" });
          return;
        }
        const wrapped = extracted.socket ? socketsByNative.get(extracted.socket) : undefined;
        if (wrapped) {
          listener({ kind: "socket", socket: wrapped });
        }
      };
      dc.subscribe(PING_CHANNEL, onRawPing);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        dc.unsubscribe(PING_CHANNEL, onRawPing);
      };
    },
  };
}
