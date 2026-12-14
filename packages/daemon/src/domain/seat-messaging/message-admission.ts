import { DAEMON_OUTBOX_ID_PREFIXES, SEAT_MESSAGE_ID_PREFIX } from "../outbox-handler.js";

/** A steer is meaningful only when the operation will wake the destination. */
export function admitSteeredWake(input: { steer?: unknown; nudge?: unknown }): "invalid_steer_type" | "steer_without_wake" | null {
  if (input.steer !== undefined && typeof input.steer !== "boolean") return "invalid_steer_type";
  if (input.steer === true && input.nudge === false) return "steer_without_wake";
  return null;
}

/** Every unsigned message shares the same stored sender, so it has no private replacement scope. */
export function admitReplaceKeySender(input: { hasKey: boolean; sender: string | null }): "sender_required" | null {
  return input.hasKey && !input.sender ? "sender_required" : null;
}

/** Names the daemon itself may mint and later execute or settle. */
export function admitCallerOutboxId(id: string, origin: "local" | "remote" = "local"): "reserved" | null {
  return DAEMON_OUTBOX_ID_PREFIXES.some((prefix) => (origin !== "remote" || prefix !== SEAT_MESSAGE_ID_PREFIX) && id.startsWith(prefix)) ? "reserved" : null;
}

const ORIGIN_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ORIGIN_SENDER = /^[^@\s]+@[^@\s]+@([^@\s]+)$/;

/** A remote acceptance carries only seat message classes and a sender from its claimed origin host. */
export function admitRemoteEnvelope(input: { messageClass: unknown; originHost: unknown; originSender: unknown }):
  "invalid_class" | "invalid_origin_host" | "invalid_origin_sender" | null {
  if (input.messageClass !== "content" && input.messageClass !== "nudge") return "invalid_class";
  if (typeof input.originHost !== "string" || !ORIGIN_HOST.test(input.originHost)) return "invalid_origin_host";
  if (typeof input.originSender !== "string" || (input.originSender !== "unknown" && ORIGIN_SENDER.exec(input.originSender)?.[1] !== input.originHost)) return "invalid_origin_sender";
  return null;
}

/** A far send may use the durable path only when this daemon can hand it to its pump. */
export function farSendFallback(input: { pumpAvailable: boolean; textPumpable: boolean }): "pump_off" | "text_unpumpable" | null {
  if (!input.pumpAvailable) return "pump_off";
  if (!input.textPumpable) return "text_unpumpable";
  return null;
}
