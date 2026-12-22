import { systemClock } from "../../src/adapters/system-clock.js";
// Test composition for gateway file ports. Production uses the same adapters in startup.
import { nodeSlackConfigFiles } from "../../src/adapters/node-slack-config-files.js";
import { defaultReadLocalImage } from "../../src/adapters/node-slack-local-attachment.js";
import { NO_PROTECTED_PATHS } from "../../src/domain/files/path-safety.js";
import { nodeSlackInboundFiles } from "../../src/adapters/node-slack-inbound-files.js";
import { subsystemSlackDeliver as deliverWith, type SubsystemSlackDeliveryOpts } from "../../src/domain/gateway/slack/slack-delivery.js";
import { buildSlackGatewayWire as wireWith, type SlackWireOpts } from "../../src/domain/gateway/slack/slack-subsystem.js";
import { SqliteThreadSeatMappings } from "../../src/adapters/sqlite-thread-seat-mappings.js";
import { sqliteDbForQueueRepo } from "../../src/adapters/sqlite-queue-ports.js";
import { createNodeSlackSocketPort } from "../../src/adapters/node-slack-socket.js";
import { nodeSlackSocketTime } from "../../src/adapters/node-slack-socket-time.js";
import { nodeMonotonicClock } from "../../src/adapters/node-monotonic-clock.js";
import type { WsLike } from "../../src/domain/gateway/slack/socket-inbound.js";

type TestDeliveryOpts = Omit<SubsystemSlackDeliveryOpts, "readLocalImage" | "monotonicClock"> & Partial<Pick<SubsystemSlackDeliveryOpts, "readLocalImage" | "monotonicClock">>;
const readLocalImage = (ref: string) => defaultReadLocalImage(ref, NO_PROTECTED_PATHS);
export const subsystemSlackDeliver = (opts: TestDeliveryOpts): SubsystemDeliverFn => deliverWith({ readLocalImage, monotonicClock: nodeMonotonicClock, ...opts });
type TestWireOpts = Omit<SlackWireOpts, "slackFiles" | "readLocalImage" | "inboundFiles" | "threadSeatMappings" | "socket" | "socketTime" | "clock" | "monotonicClock"> & Partial<Pick<SlackWireOpts, "slackFiles" | "readLocalImage" | "inboundFiles" | "threadSeatMappings" | "socket" | "socketTime" | "clock" | "monotonicClock">> & { wsFactory?: (url: string) => WsLike };
export const buildSlackGatewayWire = (opts: TestWireOpts): GatewayWire => {
  const { wsFactory, socket, ...rest } = opts;
  const nodeSocket = createNodeSlackSocketPort();
  return wireWith({ clock: systemClock, slackFiles: nodeSlackConfigFiles, readLocalImage, inboundFiles: nodeSlackInboundFiles, threadSeatMappings: new SqliteThreadSeatMappings(sqliteDbForQueueRepo(opts.queueRepo)), ...rest,
    socketTime: rest.socketTime ?? nodeSlackSocketTime,
    monotonicClock: rest.monotonicClock ?? nodeMonotonicClock,
    socket: socket ?? (wsFactory ? { ...nodeSocket, open: wsFactory } : nodeSocket) });
};
export { makeHumanReplyResolver } from "../../src/domain/gateway/slack/slack-subsystem.js";

import { makeOperatorDeliveryEngine as operatorWith, type OperatorDeliveryEngine } from "../../src/domain/gateway/operator-delivery-engine.js";
import type { SubsystemDeliverFn, GatewayWire } from "../../src/domain/gateway/gateway-subsystem.js";
type OperatorDeps = Parameters<typeof operatorWith>[0];
export const makeOperatorDeliveryEngine = (deps: Omit<OperatorDeps, "slackFiles"> & Partial<Pick<OperatorDeps, "slackFiles">>): OperatorDeliveryEngine => operatorWith({ slackFiles: nodeSlackConfigFiles, ...deps });
