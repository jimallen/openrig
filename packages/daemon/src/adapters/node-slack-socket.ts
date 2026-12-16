import dc from "node:diagnostics_channel";
import type { SlackSocketPort, WsLike } from "../domain/gateway/slack/socket-inbound.js";

const PING_CHANNEL = "undici:websocket:ping";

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
  return {
    open: (url) => wrapWebSocket(new globalThis.WebSocket(url)),
    pings: {
      subscribe: (listener) => { dc.subscribe(PING_CHANNEL, listener); },
      unsubscribe: (listener) => { dc.unsubscribe(PING_CHANNEL, listener); },
    },
  };
}
