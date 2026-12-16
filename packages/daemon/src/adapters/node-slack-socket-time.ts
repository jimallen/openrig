import type { SocketInboundTimePort, SocketInboundTimer } from "../domain/gateway/slack/socket-inbound.js";

/** Node clock and timer adapter for the Socket Mode loop. */
export const nodeSlackSocketTime: SocketInboundTimePort = {
  now: () => Date.now(),
  defer: (run, ms): SocketInboundTimer => {
    const timer = setTimeout(run, ms);
    return { cancel: () => { clearTimeout(timer); }, unref: () => { timer.unref(); } };
  },
  repeat: (run, ms): SocketInboundTimer => {
    const timer = setInterval(run, ms);
    return { cancel: () => { clearInterval(timer); }, unref: () => { timer.unref(); } };
  },
};
