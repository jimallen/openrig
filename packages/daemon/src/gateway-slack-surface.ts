// S10 — the narrow @openrig/daemon/gateway-slack surface: exactly what the CLI's surviving
// config verbs (`rig slack setup/status/verify/channel-map`) consume after the relay cutover re-homed the
// slack modules into the daemon. Same dep-rail pattern as gateway-protocol / human-registry:
// the CLI lazy-imports this at invocation; nothing else is exported.

export {
  configPathFor,
  staticReadiness,
  DEFAULT_CONFIG,
  type SlackConnectorConfig,
  type ReadinessItem,
} from "./domain/gateway/slack/config.js";
export { loadConfig, saveConfig } from "./adapters/node-slack-config-files.js";
export { resolveSecret, checkEnvFilePermissions } from "./domain/gateway/slack/secrets.js";
export {
  mappedChannels,
  validateChannelMap,
  setChannelMapEntry,
  removeChannelMapEntry,
  type ChannelMapEntry,
  type MappedChannel,
} from "./domain/gateway/slack/channel-map.js";
export {
  buildSlackAppManifest,
  CANONICAL_MANIFEST_SOURCES,
  type SlackAppManifest,
  type SlackManifestBundle,
} from "./domain/gateway/slack/manifest.js";
export { FEATURE_SCOPES, BASELINE_REQUIRED_SCOPES } from "./domain/gateway/slack/capabilities.js";
export { channelStateDigest, type ChannelActor } from "./domain/gateway/channel-operations.js";
import { runChannelOperation as coreRunChannelOperation } from "./domain/gateway/channel-operations.js";
import { nodeChannelOperationsLedger } from "./adapters/node-channel-operations-files.js";
import { systemClock } from "./adapters/system-clock.js";
export const runChannelOperation = <T>(
  input: Parameters<typeof coreRunChannelOperation<T>>[0],
  home: string,
): ReturnType<typeof coreRunChannelOperation<T>> => coreRunChannelOperation(input, home, nodeChannelOperationsLedger, systemClock);
// workspaces-o9o.183: the domain's Slack checks take their HTTP as a port; the CLI's `rig slack verify` gets the production
// transport here (an adapter: the surface is outside the domain).
export { slackHttpTransport } from "./adapters/slack-http-transport.js";
export {
  verifyScopes,
  verifyChannelMembership,
  type SlackTransport,
  type ScopeVerdict,
} from "./domain/gateway/slack/slack-api.js";
