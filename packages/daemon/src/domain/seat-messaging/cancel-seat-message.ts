// workspaces-43k2.77 (U1, F225): Authorized seat-message cancellation domain service.
// Enforces reason presence, destination-seat ownership, and `mayAccessSeatMessages` authorization
// inside the `seat-messaging` bounded context so neither HTTP routes nor in-process callers can
// bypass cancel authorization or destination-seat checks.
import type { OutboxCustody } from "../outbox-handler.js";
import type { Instant } from "../time-values.js";
import type { MessageHandOff } from "./hand-off.js";
import type { SeatMessages } from "./message-store.js";
import type { MessageId } from "./ports.js";
import { mayAccessSeatMessages } from "./redelivery-cancel.js";

/** Recorded as `retired_by` when a cancellation came from a plain shell with no seat identity. */
export const UNATTRIBUTED_OPERATOR = "operator (no seat identity)";

export interface CancelSeatMessagePorts {
  readonly outbox: Pick<OutboxCustody, "getById">;
  readonly store: Pick<SeatMessages, "isRedeliveryTo" | "actorSharesRigWith" | "senderOf" | "cancel">;
  readonly handOff?: Pick<MessageHandOff, "cancel"> | undefined;
  readonly settledCancel?: ((id: MessageId, reason: string, actor: string | null) => boolean) | undefined;
  readonly operatorSeat: () => string | null | undefined;
  readonly now: () => Instant;
}

export interface CancelSeatMessageInput {
  readonly seat: string;
  readonly id: MessageId;
  /** Authenticated seat session, or null/undefined for a plain shell (human operator at keyboard). */
  readonly actingSession: string | null | undefined;
  readonly reason: unknown;
}

export type CancelSeatMessageResult =
  | { readonly kind: "invalid_reason" }
  | { readonly kind: "not_found"; readonly id: MessageId; readonly seat: string }
  | { readonly kind: "forbidden"; readonly actor: string; readonly id: MessageId; readonly seat: string; readonly isRedelivery: boolean }
  | { readonly kind: "not_open"; readonly id: MessageId }
  | { readonly kind: "cancelled"; readonly id: MessageId };

/** Cancel one seat message after verifying reason, destination-seat ownership, and caller authority. */
export function cancelSeatMessage(
  input: CancelSeatMessageInput,
  ports: CancelSeatMessagePorts,
): CancelSeatMessageResult {
  if (typeof input.reason !== "string" || !input.reason.trim()) {
    return { kind: "invalid_reason" };
  }
  const { seat, id, reason } = input;
  if (ports.outbox.getById(id)?.destinationSession !== seat) {
    return { kind: "not_found", id, seat };
  }
  const actor = input.actingSession ?? UNATTRIBUTED_OPERATOR;
  const authActor = actor === UNATTRIBUTED_OPERATOR ? undefined : actor;
  const allowed = mayAccessSeatMessages(
    authActor,
    seat,
    ports.operatorSeat,
    () => ports.store.isRedeliveryTo(id, seat) && ports.store.actorSharesRigWith(actor, seat),
    false,
    () => ports.store.senderOf(id),
  );
  if (!allowed) {
    return {
      kind: "forbidden",
      actor,
      id,
      seat,
      isRedelivery: ports.store.isRedeliveryTo(id, seat),
    };
  }
  const cancelled = ports.handOff
    ? ports.handOff.cancel(id, reason, actor)
    : ports.settledCancel
      ? ports.settledCancel(id, reason, actor)
      : ports.store.cancel(id, reason, ports.now(), actor);
  return cancelled ? { kind: "cancelled", id } : { kind: "not_open", id };
}

export interface CancelSeatRedeliveriesPorts {
  readonly store: Pick<SeatMessages, "actorSharesRigWith" | "openRedeliveries" | "cancel">;
  readonly handOff?: Pick<MessageHandOff, "cancel"> | undefined;
  readonly settledCancel?: ((id: MessageId, reason: string, actor: string | null) => boolean) | undefined;
  readonly operatorSeat: () => string | null | undefined;
  readonly now: () => Instant;
}

export interface CancelSeatRedeliveriesInput {
  readonly seat: string;
  /** Authenticated seat session, or null/undefined for a plain shell (human operator at keyboard). */
  readonly actingSession: string | null | undefined;
  readonly reason: unknown;
}

export type CancelSeatRedeliveriesResult =
  | { readonly kind: "invalid_reason" }
  | { readonly kind: "forbidden"; readonly actor: string; readonly seat: string }
  | { readonly kind: "cancelled"; readonly seat: string; readonly cancelled: readonly MessageId[] };

/** Cancel all open re-deliveries to a seat after verifying reason and caller authority. */
export function cancelSeatRedeliveries(
  input: CancelSeatRedeliveriesInput,
  ports: CancelSeatRedeliveriesPorts,
): CancelSeatRedeliveriesResult {
  if (typeof input.reason !== "string" || !input.reason.trim()) {
    return { kind: "invalid_reason" };
  }
  const { seat, reason } = input;
  const actor = input.actingSession ?? UNATTRIBUTED_OPERATOR;
  const authActor = actor === UNATTRIBUTED_OPERATOR ? undefined : actor;
  const allowed = mayAccessSeatMessages(
    authActor,
    seat,
    ports.operatorSeat,
    () => ports.store.actorSharesRigWith(actor, seat),
    false,
  );
  if (!allowed) {
    return { kind: "forbidden", actor, seat };
  }
  const at = ports.now();
  const cancelled = ports.store.openRedeliveries(seat).filter((id) =>
    ports.handOff
      ? ports.handOff.cancel(id, reason, actor)
      : ports.settledCancel
        ? ports.settledCancel(id, reason, actor)
        : ports.store.cancel(id, reason, at, actor),
  );
  return { kind: "cancelled", seat, cancelled: [...cancelled].sort() };
}
