// workspaces-43k2.77 (U1, F239 & F226): Cross-host far-send admission, replay/conflict check,
// bound vs far_unbound target selection, FAR_WAIT_MS cap, and far_held outcome classification.
// Lives in the `seat-messaging` bounded context beside `remote-acceptance.ts` so HTTP routes stay thin.
import { DAEMON_OUTBOX_ID_PREFIXES, admitCallerOutboxId, type OutboxCustody } from "../outbox-handler.js";
import { containsPasteTerminator } from "../packet-text.js";
import { splitMarkedBlock } from "../seat-gate-marker.js";
import { startsLikeCommand } from "../terminal/ports.js";
import { farSeatName, type FarDaemons } from "./far-daemon.js";
import type { MessageHandOff } from "./hand-off.js";
import { admitFarTarget, farSendFallback } from "./message-admission.js";
import { isSameMessage, storedIdentityOf } from "./message-identity.js";
import { mintMessageId } from "./message-ids.js";
import type { SeatMessages } from "./message-store.js";
import { formatNonSeatSender } from "./non-seat-sender.js";
import { messageId } from "./ports.js";
import { envelopeLabelFromEnveloped, type HostDirectory } from "./reply-path.js";
import { targetNode } from "./target-node.js";

/** How long `send-far` waits for the far accept before it says `accepted`. Over the pump's tick, so a far daemon that answers is `held` at once. */
export const FAR_WAIT_MS = 8_000;

/** Maximum byte size for a pump-carried cross-host message (mirrors `MESSAGE_MAX_BYTES`). */
const FAR_MESSAGE_MAX_BYTES = 1024 * 1024;
const CALLER_MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UTF8_ENCODER = new TextEncoder();

function isFarTextPumpable(text: string): boolean {
  if (startsLikeCommand(text) || /^\s*!/.test(text)) return false;
  if (containsPasteTerminator(text)) return false;
  if (splitMarkedBlock(text).text.trim() === "") return false;
  return UTF8_ENCODER.encode(text).length <= FAR_MESSAGE_MAX_BYTES;
}

export interface SendFarMessageInput {
  readonly host: string;
  readonly session: string;
  readonly text: string;
  readonly deliveryId?: string | undefined;
  readonly waitMs?: number | undefined;
  readonly urgent?: boolean | undefined;
  /** Transport-derived local seat session, or null/undefined when unauthenticated. */
  readonly senderSession?: string | null | undefined;
  readonly operatorLabel?: string | null | undefined;
  readonly osUser?: string | null | undefined;
}

export interface SendFarMessagePorts {
  readonly handOff?: Pick<MessageHandOff, "accept" | "awaitReceived"> | undefined;
  readonly far?: Pick<FarDaemons, "selfHost" | "boundTarget" | "capability" | "seatAnswer" | "takeUrgencyAcknowledgement"> | undefined;
  readonly hosts?: HostDirectory | undefined;
  readonly outbox?: Pick<OutboxCustody, "getById"> | undefined;
  readonly seatMessages?: {
    readonly outcomeOf: SeatMessages["outcomeOf"];
    readonly headOf: (seat: string) => { readonly pauseReason: string | null } | null;
  } | undefined;
  readonly isKnownSeat?: ((name: string) => boolean) | undefined;
}

export type SendFarMessageResult =
  | { readonly kind: "invalid_delivery_id"; readonly error: string }
  | { readonly kind: "far_legacy"; readonly reason: string; readonly unbound: boolean }
  | { readonly kind: "identity_conflict" }
  | { readonly kind: "already_ended"; readonly messageId: string; readonly host: string }
  | { readonly kind: "far_unreachable"; readonly host: string }
  | { readonly kind: "far_target_unavailable"; readonly host: string; readonly session: string }
  | { readonly kind: "seat_identity_ambiguous"; readonly reason: string }
  | { readonly kind: "unverifiable"; readonly messageId: string; readonly host: string }
  | {
      readonly kind: "received" | "accepted" | "held";
      readonly messageId: string;
      readonly host: string;
      readonly urgency?: "urgent";
      readonly binding?: "far_unbound";
    };

/** Admit and hand off one cross-host far message through the local pump. */
export async function sendFarMessage(
  input: SendFarMessageInput,
  ports: SendFarMessagePorts,
): Promise<SendFarMessageResult> {
  if (input.deliveryId !== undefined) {
    if (!CALLER_MESSAGE_ID_RE.test(input.deliveryId)) {
      return {
        kind: "invalid_delivery_id",
        error: "deliveryId must be 1-128 characters of letters, digits, '.', '_', ':' or '-', starting with a letter or digit. No text was sent.",
      };
    }
    if (admitCallerOutboxId(input.deliveryId) === "reserved") {
      return {
        kind: "invalid_delivery_id",
        error: `deliveryId may not start with a daemon-reserved prefix (${DAEMON_OUTBOX_ID_PREFIXES.join(", ")}). No text was sent.`,
      };
    }
  }

  const { host, session, text } = input;
  const handOff = ports.handOff;
  const far = ports.far;
  const selfHost = handOff && far ? far.selfHost : null;
  const farFallback = farSendFallback({
    pumpAvailable: Boolean(selfHost),
    textPumpable: isFarTextPumpable(text),
  });
  if (farFallback === "pump_off" || !handOff || !far || !selfHost) {
    return { kind: "far_legacy", reason: "this daemon's message pump is off", unbound: false };
  }
  if (farFallback === "text_unpumpable") {
    return { kind: "far_legacy", reason: "this text cannot be carried by the pump", unbound: false };
  }

  const sender = input.senderSession ?? undefined;
  const isKnownSeat = ports.isKnownSeat ?? (() => false);
  const attributedSender = sender ?? formatNonSeatSender({
    label: envelopeLabelFromEnveloped(text) ?? input.operatorLabel,
    host: ports.hosts?.nameFor(selfHost) ?? selfHost,
    osUser: input.osUser,
    isKnownSeat,
  });

  const old = input.deliveryId !== undefined ? ports.outbox?.getById(input.deliveryId) : undefined;
  if (old) {
    // workspaces-865n: the one rule; a far send is named by its host and the seat asked for there.
    const stored = storedIdentityOf(old);
    if (!stored || !isSameMessage(stored, { sender: attributedSender, destination: { kind: "far", host, requestedSeat: session }, body: text, messageClass: "content" })) {
      return { kind: "identity_conflict" };
    }
    const state = ports.seatMessages?.outcomeOf(messageId(old.outboxId)) ?? "unknown";
    if (state === "undeliverable" || state === "unknown") {
      return { kind: "already_ended", messageId: old.outboxId, host };
    }
    if (state === "unverifiable") {
      return { kind: "unverifiable", messageId: old.outboxId, host };
    }
    return {
      kind: state === "received" ? "received" : "accepted",
      messageId: old.outboxId,
      host,
      ...(input.urgent === true && far.takeUrgencyAcknowledgement(host, old.outboxId) ? { urgency: "urgent" as const } : {}),
      ...(old.farBindingMode ? { binding: old.farBindingMode } : {}),
    };
  }

  const farTarget = await admitFarTarget(host, session, far);
  if (farTarget.kind === "unavailable") return { kind: "far_unreachable", host };
  if (farTarget.kind === "no_bound_target") return { kind: "far_target_unavailable", host, session };
  if (farTarget.kind === "legacy") return { kind: "far_legacy", reason: farTarget.reason, unbound: farTarget.unbound };

  const seat = farSeatName(host, farTarget.seat);
  const id = input.deliveryId ?? mintMessageId();
  const accepted = handOff.accept(
    {
      id: messageId(id),
      seat,
      body: text,
      sender: attributedSender,
      identityProvenance: sender ? "transport:v1" : "origin-unknown:v1",
      messageClass: "content",
      lane: 2,
      ...(input.urgent === true ? { urgency: "urgent" as const } : {}),
      farRequestedSeat: session,
      ...(farTarget.kind === "bound" ? { requireTargetNode: true } : {}),
      ...(farTarget.kind === "unbound" ? { farBindingMode: "far_unbound" as const } : {}),
    },
    farTarget.kind === "bound" ? targetNode.node(farTarget.nodeId) : targetNode.noLocalNode(),
  );
  if (accepted.kind === "conflict") return { kind: "identity_conflict" };
  if (accepted.kind === "ambiguous") return { kind: "seat_identity_ambiguous", reason: accepted.reason };

  const waitMs = typeof input.waitMs === "number" ? Math.min(Math.max(input.waitMs, 0), FAR_WAIT_MS) : FAR_WAIT_MS;
  const outcome = accepted.kind === "ended"
    ? (accepted.received ? "received" : accepted.unverifiable ? "unverifiable" : "undeliverable")
    : await handOff.awaitReceived(messageId(id), waitMs);

  if (outcome === "undeliverable") return { kind: "already_ended", messageId: id, host };
  if (outcome === "unverifiable") return { kind: "unverifiable", messageId: id, host };

  const urgency = input.urgent === true && far.takeUrgencyAcknowledgement(host, id) ? ("urgent" as const) : undefined;
  const binding = farTarget.kind === "unbound" ? ("far_unbound" as const) : undefined;
  if (outcome === "received") {
    return {
      kind: "received",
      messageId: id,
      host,
      ...(urgency ? { urgency } : {}),
      ...(binding ? { binding } : {}),
    };
  }
  const kind = ports.seatMessages?.headOf(seat)?.pauseReason === "far_held" ? "held" : "accepted";
  return {
    kind,
    messageId: id,
    host,
    ...(urgency ? { urgency } : {}),
    ...(binding ? { binding } : {}),
  };
}
