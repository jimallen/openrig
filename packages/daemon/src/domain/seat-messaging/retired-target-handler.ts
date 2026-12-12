import type { StoredMessage } from "./message-store.js";
import type { SeatFate } from "./pump-ports.js";
import type { GateRecord, MessageId } from "./ports.js";
import type { Instant } from "../time-values.js";

/** Retired-target handling is composed at startup with the owning queue and receipt ports. */
export interface RetiredTargetHandler {
  settle(message: StoredMessage, unwantedReason: string | null, fate: SeatFate): "settled" | "hold" | "fallback";
  cancel(id: MessageId, reason: string, at: Instant, actor: string | null): boolean;
  receive(record: GateRecord, gateVersion: number): boolean;
  sweep(): void;
}
