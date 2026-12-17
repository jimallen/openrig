import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../time-values.js";

export interface ChannelOperationLedger {
  appendLine(file: string, line: string): void;
}

/** Deliberately small, value-free snapshots: credentials, handles, message bodies,
 * and connector responses never enter the lifecycle ledger. */
export interface ChannelState {
  enabled?: boolean;
  active?: boolean;
  digest?: string;
  ready?: boolean | null;
}

export interface ChannelActor {
  actor: string;
  provenance: "transport:v1" | "claimed:v1" | "origin-unknown:v1" | "seat-credential:v1";
  reason: string;
}

export interface ChannelOperation extends ChannelActor {
  id: string;
  at: string;
  action: "enable" | "disable" | "configure" | "verify" | "binding";
  subject: string;
  before: ChannelState;
  after: ChannelState | null;
  effect: "started" | "applied" | "no-op" | "observed" | "failed";
}

export function channelStateDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * workspaces-43k2.11: the reason a channel operation records is the one its caller gave; nothing supplies one on the caller's
 * behalf, so the lifecycle ledger never carries a reason nobody gave. The refusal for a missing (or blank) reason, in words the
 * operator acts on; null when the reason can be recorded. runChannelOperation refuses the same case as its last line of defence.
 */
export function channelOperationReasonRefusal(action: ChannelOperation["action"], reason: string): string | null {
  if (reason.trim()) return null;
  if (action === "enable") return "Enabling human delivery requires --reason describing why delivery is being turned on.";
  if (action === "disable") return "Disabling human delivery requires --reason describing the shutdown.";
  return `A channel ${action} requires a reason.`;
}

/** A start receipt survives a crash between the effect and its completion receipt.
 * Failure to write the start refuses BEFORE the effect; incomplete is never success. */
export async function runChannelOperation<T>(input: ChannelActor & {
  action: ChannelOperation["action"];
  subject: string;
  before: ChannelState;
  run: () => Promise<{ value: T; after: ChannelState; effect: "applied" | "no-op" | "observed" }>;
}, home: string, ledger: ChannelOperationLedger, clock: Clock): Promise<{ value: T; receipt: ChannelOperation }> {
  if (!input.actor.trim() || !input.reason.trim()) throw new Error("channel operation requires actor and reason");
  const file = join(home, "state", "human-channel-operations.jsonl");
  const base = {
    id: randomUUID(), actor: input.actor, provenance: input.provenance,
    reason: input.reason, action: input.action, subject: input.subject, before: input.before,
  };
  const append = (after: ChannelState | null, effect: ChannelOperation["effect"]): ChannelOperation => {
    const receipt = { ...base, at: clock.now(), after, effect };
    ledger.appendLine(file, JSON.stringify(receipt) + "\n");
    return receipt;
  };
  append(null, "started");
  try {
    const result = await input.run();
    return { value: result.value, receipt: append(result.after, result.effect) };
  } catch (error) {
    append(null, "failed");
    throw error;
  }
}
