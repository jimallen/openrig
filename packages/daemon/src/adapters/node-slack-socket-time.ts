import type { SocketInboundTimePort, SocketInboundTimer } from "../domain/gateway/slack/socket-inbound.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { systemClock } from "./system-clock.js";

/** Node clock and timer adapter for the Socket Mode loop. */
export const nodeSlackSocketTime: SocketInboundTimePort = {
  clock: systemClock,
  monotonicClock: nodeMonotonicClock,
  defer: (run, ms): SocketInboundTimer => {
    const timer = setTimeout(run, ms);
    return { cancel: () => { clearTimeout(timer); }, unref: () => { timer.unref(); } };
  },
  repeat: (run, ms): SocketInboundTimer => {
    const timer = setInterval(run, ms);
    return { cancel: () => { clearInterval(timer); }, unref: () => { timer.unref(); } };
  },
};
