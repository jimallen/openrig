import { admitCallerOutboxId } from "../outbox-handler.js";
import { containsPasteTerminator } from "../packet-text.js";
import { splitMarkedBlock } from "../seat-gate-marker.js";
import { startsLikeCommand } from "../terminal/ports.js";
import type { FarBoundTarget, FarCapability, FarSeatAnswer } from "./far-daemon.js";
import type { NodeId } from "../node-id.js";

export { admitCallerOutboxId };

/** One limit, the held-message quota's: a row is stored, and a pumped one is retried until it arrives. */
export const MESSAGE_MAX_BYTES: number = 1024 * 1024;
const PUMP_UTF8_ENCODER = new TextEncoder();

/** Whether a message body can be carried by the durable seat-message pump (not a slash/bang command,
 *  no paste terminator, and non-blank after marker stripping). Byte size is checked separately so
 *  oversized bodies report HTTP 413 rather than 400. */
export function isPumpableMessageText(text: string): boolean {
  if (startsLikeCommand(text) || /^\s*!/.test(text)) return false;
  if (containsPasteTerminator(text)) return false;
  return splitMarkedBlock(text).text.trim() !== "";
}

/** Whether a message body fits within the 1 MiB seat-message byte cap. */
export function isMessageWithinByteLimit(text: string): boolean {
  return PUMP_UTF8_ENCODER.encode(text).length <= MESSAGE_MAX_BYTES;
}

/** A steer is meaningful only when the operation will wake the destination. */
export function admitSteeredWake(input: { steer?: unknown; nudge?: unknown }): "invalid_steer_type" | "steer_without_wake" | null {
  if (input.steer !== undefined && typeof input.steer !== "boolean") return "invalid_steer_type";
  if (input.steer === true && input.nudge === false) return "steer_without_wake";
  return null;
}

/** Every unsigned message shares the same stored sender, so it has no private replacement scope. */
export function admitReplaceKeySender(input: { hasKey: boolean; sender: string | null }): "sender_required" | null {
  const sender = input.sender?.trim();
  return input.hasKey && (!sender || sender.toLowerCase() === "unknown") ? "sender_required" : null;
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

/** Probe the far daemon before this daemon commits a message for its seat. */
export async function admitFarTarget(host: string, session: string, ports: {
  boundTarget: (host: string, session: string) => Promise<FarBoundTarget>;
  capability: (host: string) => Promise<FarCapability>;
  seatAnswer: (host: string, session: string) => Promise<FarSeatAnswer>;
}): Promise<
  | { kind: "bound"; seat: string; nodeId: NodeId }
  | { kind: "unbound"; seat: string }
  | { kind: "legacy"; reason: string; unbound: boolean }
  | { kind: "unavailable" }
  | { kind: "no_bound_target" }
> {
  const bound = await ports.boundTarget(host, session);
  if (bound.kind === "bound") return { kind: "bound", seat: bound.seat, nodeId: bound.nodeId };
  if (bound.kind === "unavailable") return { kind: "unavailable" };
  if (bound.kind === "no") return { kind: "no_bound_target" };
  const capability = await ports.capability(host);
  if (capability === "unknown") return { kind: "unavailable" };
  if (capability === "legacy") return { kind: "legacy", reason: `${host} has no accept route (far_unbound)`, unbound: true };
  const seatAnswer = await ports.seatAnswer(host, session);
  if (seatAnswer.kind === "unreachable") return { kind: "unavailable" };
  if (seatAnswer.kind === "no") return { kind: "legacy", reason: `${session} on ${host} has no gate (far_unbound)`, unbound: true };
  return { kind: "unbound", seat: seatAnswer.seat };
}
