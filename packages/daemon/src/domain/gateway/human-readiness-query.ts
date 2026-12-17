import type { Clock } from "../time-values.js";
import type { CredentialFileReader } from "../credential-file.js";
import { loadHumanRegistry, type HumanFragment, type HumanRegistryFiles } from "./human-registry.js";
import { resolveHumanDeliveryReadiness, type HumanDeliveryReadiness } from "./human-readiness.js";
import { loadConfig, type SlackConnectorFiles } from "./slack/config.js";
import type { SlackTransport } from "./slack/slack-api.js";
import { resolveSecret } from "./slack/secrets.js";

/** Published Gateway read: callers receive delivery readiness, never connector credentials. */
export interface HumanReadinessQuery {
  read(human: HumanFragment, gatewayState: string): Promise<HumanDeliveryReadiness>;
}

export function makeHumanReadinessQuery(deps: {
  home: string;
  configFiles: SlackConnectorFiles;
  credentialFiles: CredentialFileReader;
  env: Record<string, string | undefined>;
  slackTransport: SlackTransport;
  clock: Clock;
}): HumanReadinessQuery {
  return {
    async read(human, gatewayState) {
      try {
        const config = loadConfig(deps.home, deps.configFiles);
        const token = resolveSecret("SLACK_BOT_TOKEN", { envFile: config.secretsEnvFile ?? undefined, credentialFiles: deps.credentialFiles, env: deps.env });
        const result = await resolveHumanDeliveryReadiness({ human, config, gatewayState, botToken: token }, { slackTransport: deps.slackTransport, clock: deps.clock });
        if (!token) return result;
        const redact = (value: string): string => value.split(token).join("[redacted]");
        return { ...result, connector: { kind: redact(result.connector.kind), ref: redact(result.connector.ref) },
          reason: redact(result.reason), nextAction: result.nextAction === null ? null : redact(result.nextAction) };
      } catch {
        // A lower-level exception can itself contain a secret; do not carry it to Health or the route.
        throw new Error("human delivery readiness unavailable");
      }
    },
  };
}

/** Published Gateway read: delivery readiness of the registered human at an address, or null when no registered human has it.
 *  The registry lookup is Gateway's own (43k2.18: Health used to load the registry itself). */
export async function readRegisteredHumanReadiness(files: HumanRegistryFiles, home: string, address: string, gatewayState: string, query: HumanReadinessQuery): Promise<HumanDeliveryReadiness | null> {
  const registry = loadHumanRegistry(home, files);
  const human = registry.ok ? registry.entities.find((h) => h.address === address) : undefined;
  if (!human) return null;
  return query.read(human, gatewayState);
}
