/**
 * workspaces-ulss, in the seat messaging context. Invariant, owned by the message (cancel-message, cancel-redeliveries):
 *
 *   A message is ended by hand only by its sender, the host's operator seat, or a person at a plain shell. A relaunch's re-delivery may also
 *   be ended by any seat of the destination seat's own rig: it keeps its original sender, so without this the rig that has to clear a failed
 *   launch's backlog cannot (exec-cos@eztrack, 61 queued, 2026-11-21). An original message never widens this way.
 *
 * Every close by hand records who and why on the row (MessageStore.cancel). Which rig a seat is in is the caller's lookup (the transport
 * route resolves each name to its session row's rig); this module only judges it.
 */

/** True when the actor's rig and the destination seat's rig are one known rig. An unknown rig (null or empty) is of no rig. */
export function seatsShareRig(actorRig: string | null, seatRig: string | null): boolean {
  return !!actorRig && actorRig === seatRig;
}

/** The shared cooperative reader/canceller rule. Only individual cancellation supplies a message sender. */
export function mayAccessSeatMessages(actor: string | undefined, seat: string, operator: string | null | undefined | (() => string | null | undefined), sharesRig: () => boolean, allowDestination: boolean, senderOf?: () => string | null): boolean {
  return !actor || (senderOf !== undefined && actor === senderOf()) || actor === (typeof operator === "function" ? operator() : operator) || (allowDestination && actor === seat) || sharesRig();
}
