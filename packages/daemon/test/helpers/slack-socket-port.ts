import { createNodeSlackSocketPort } from "../../src/adapters/node-slack-socket.js";
import { startSocketInbound, type PingChannel, type SlackSocketPort, type SocketInboundDeps, type WsLike } from "../../src/domain/gateway/slack/socket-inbound.js";
import type { InboundRouter } from "../../src/domain/gateway/slack/inbound.js";

/** Test composition root: preserve the old fixture seams while production requires one port. */
export type TestSocketDeps = Omit<SocketInboundDeps, "socket"> & {
  socket?: SlackSocketPort;
  wsFactory?: (url: string) => WsLike;
  pingChannel?: PingChannel;
};

export function startTestSocketInbound(appToken: string, router: InboundRouter, deps: TestSocketDeps) {
  const { socket, wsFactory, pingChannel, ...rest } = deps;
  const platform = socket ?? createNodeSlackSocketPort();
  return startSocketInbound(appToken, router, {
    ...rest,
    socket: { open: wsFactory ?? ((url) => platform.open(url)), pings: pingChannel ?? platform.pings },
  });
}
