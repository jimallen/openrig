import { runChannelOperation, type ChannelActor, type ChannelOperation, type ChannelOperationLedger, type ChannelState } from "./channel-operations.js";
import type { SlackConnectorConfig } from "./slack/config.js";
import type { Clock } from "../time-values.js";

export type SlackOperation = "enable" | "disable";
export interface SlackLifecycleValue { seeded: number; onlineStatus: string }
export type SlackLifecycleInput = ChannelActor & { operation: SlackOperation; home: string };
export interface SlackLifecyclePorts {
  loadConfig: () => SlackConnectorConfig;
  state: () => ChannelState;
  seedBacklog: (config: SlackConnectorConfig) => Promise<SlackLifecycleValue>;
  saveConfig: (config: SlackConnectorConfig) => void;
  restart: () => void;
  ledger: ChannelOperationLedger;
  clock: Clock;
}
export type SlackLifecycle = (input: SlackLifecycleInput, ports: SlackLifecyclePorts) => Promise<{ value: SlackLifecycleValue; receipt: ChannelOperation }>;

/** A serialized gateway-owned lifecycle; effects are provided by the caller. */
export function createSlackLifecycleOperation(): SlackLifecycle {
  let tail: Promise<unknown> = Promise.resolve();
  return (input, ports) => {
    const pending = tail.then(async () => {
      const config = ports.loadConfig();
      const enabled = input.operation === "enable";
      return runChannelOperation({
        action: input.operation, subject: "slack", actor: input.actor, provenance: input.provenance,
        reason: input.reason, before: ports.state(),
        run: async () => {
          let value = { seeded: 0, onlineStatus: `slack connector already ${enabled ? "enabled" : "disabled"}; no change` };
          if (config.enabled === enabled) return { value, after: ports.state(), effect: "no-op" };
          if (enabled) value = await ports.seedBacklog(config);
          else value.onlineStatus = "slack connector disabled";
          ports.saveConfig({ ...config, enabled });
          ports.restart();
          return { value, after: ports.state(), effect: "applied" };
        },
      }, input.home, ports.ledger, ports.clock);
    });
    tail = pending.catch(() => undefined);
    return pending;
  };
}
