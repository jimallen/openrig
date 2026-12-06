// Test composition for gateway file ports. Production uses the same adapters in startup.
import { nodeSlackConfigFiles } from "../../src/adapters/node-slack-config-files.js";
import { defaultReadLocalImage } from "../../src/adapters/node-slack-local-attachment.js";
import { NO_PROTECTED_PATHS } from "../../src/domain/files/path-safety.js";
import { nodeSlackInboundFiles } from "../../src/adapters/node-slack-inbound-files.js";
import { subsystemSlackDeliver as deliverWith, type SubsystemSlackDeliveryOpts } from "../../src/domain/gateway/slack/slack-delivery.js";
import { buildSlackGatewayWire as wireWith, type SlackWireOpts } from "../../src/domain/gateway/slack/slack-subsystem.js";
import { SqliteThreadSeatMappings } from "../../src/adapters/sqlite-thread-seat-mappings.js";
import { sqliteDbForQueueRepo } from "../../src/adapters/sqlite-queue-ports.js";

type TestDeliveryOpts = Omit<SubsystemSlackDeliveryOpts, "readLocalImage"> & Partial<Pick<SubsystemSlackDeliveryOpts, "readLocalImage">>;
const readLocalImage = (ref: string) => defaultReadLocalImage(ref, NO_PROTECTED_PATHS);
export const subsystemSlackDeliver = (opts: TestDeliveryOpts) => deliverWith({ readLocalImage, ...opts });
type TestWireOpts = Omit<SlackWireOpts, "slackFiles" | "readLocalImage" | "inboundFiles" | "threadSeatMappings"> & Partial<Pick<SlackWireOpts, "slackFiles" | "readLocalImage" | "inboundFiles" | "threadSeatMappings">>;
export const buildSlackGatewayWire = (opts: TestWireOpts) => wireWith({ slackFiles: nodeSlackConfigFiles, readLocalImage, inboundFiles: nodeSlackInboundFiles, threadSeatMappings: new SqliteThreadSeatMappings(sqliteDbForQueueRepo(opts.queueRepo)), ...opts });
export { makeHumanReplyResolver } from "../../src/domain/gateway/slack/slack-subsystem.js";

import { makeOperatorDeliveryEngine as operatorWith } from "../../src/domain/gateway/operator-delivery-engine.js";
type OperatorDeps = Parameters<typeof operatorWith>[0];
export const makeOperatorDeliveryEngine = (deps: Omit<OperatorDeps, "slackFiles"> & Partial<Pick<OperatorDeps, "slackFiles">>) => operatorWith({ slackFiles: nodeSlackConfigFiles, ...deps });
