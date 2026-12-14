// workspaces-x4ek: the acting identity one daemon relays to another (a Mission Control action on another host's item), decided once,
// here, in the seat-identity context. Pure: the host ids and the request's hop come in as arguments, and nothing here reads the boot
// self-host id, a header, a socket or the hosts registry. The routes translate those facts (routes/mission-control.ts on the forward,
// routes/require-sender-identity.ts on the receive) and map a refusal to a response.
//
// The trust it encodes (build-arch ruling on x4ek, 2026-12-04, at release-7 60f914167). The receiver admits a whole tailnet host and
// authenticates no daemon (workspaces-06u5, Jim 2026-12-03, "Trust the tailnet"). A relayed actor is therefore an ASSERTION by an admitted
// peer that it verified the actor one hop away: attribution, never a credential checked at the receiver (relay:v1, never
// transport:v1 or seat-credential:v1), and never a seat of the receiving host. What these rules catch is a cooperative peer that is wrong,
// stale or mixed-version, not a peer that forges every header consistently (out of scope by the same decision).
//
// Invariants:
//   - The forward carries exactly one host qualifier: the forwarding daemon's own id, added to a bare member@rig. Never the target's id, a
//     reserved id, a missing id, or a second qualifier.
//   - Exactly one hop: only an action that started on the forwarding host is relayed.
//   - A relayed actor names the host that relayed it, and that host is not the receiver.

/** A seat name with every part non-empty: member@rig (local) or member@rig@host (another host's seat). */
function partsOf(actor: string): string[] | null {
  const parts = actor.split("@");
  return parts.every((part) => part !== "") ? parts : null;
}

export type RelayRefusalCode = "relay_host_unresolved" | "relay_host_collision" | "relay_chain_refused" | "relay_actor_invalid";

export type RelayedActorToSend =
  | { kind: "relay"; actor: string; relayHost: string }
  | { kind: "refused"; code: RelayRefusalCode; message: string };

/**
 * The actor a forwarding daemon sends, or why it sends nothing. `actor` is the one its own acting-identity rule resolved (a self-qualified
 * name is already canonical, bare). `startedHere` is false for a request that came from another host or carried a relay marker: relaying
 * it again would be a second hop.
 */
export function relayedActorToSend(input: {
  actor: string;
  selfHostId: string | null;
  targetHostId: string;
  reservedHostIds: ReadonlySet<string>;
  startedHere: boolean;
}): RelayedActorToSend {
  const { actor, selfHostId, targetHostId } = input;
  if (!input.startedHere) {
    return { kind: "refused", code: "relay_chain_refused", message: `This action reached this daemon from another host; it is relayed only from the host where it started, so it is not forwarded to ${targetHostId}. Run it on that host. Nothing was changed.` };
  }
  if (!selfHostId || input.reservedHostIds.has(selfHostId)) {
    return { kind: "refused", code: "relay_host_unresolved", message: `This daemon has no host id it can name itself by (${selfHostId === null || selfHostId === "" ? "none resolved" : `"${selfHostId}" is reserved`}), so ${targetHostId} could not tell which host the actor ${actor} belongs to. Set host.name on this host, then ask the operator to restart the daemon. Nothing was changed.` };
  }
  if (selfHostId === targetHostId) {
    return { kind: "refused", code: "relay_host_collision", message: `This daemon's host id "${selfHostId}" is the same as the target host's, so ${actor} would be read there as one of its own seats. Give the two hosts different names (host.name), then ask the operator to restart the daemon whose id changed. Nothing was changed.` };
  }
  const parts = partsOf(actor);
  if (parts?.length === 3) {
    return { kind: "refused", code: "relay_chain_refused", message: `${actor} is a seat of another host; this daemon relays only its own seats, so it is not forwarded to ${targetHostId}. Run it on that seat's host. Nothing was changed.` };
  }
  if (parts?.length !== 2) {
    return { kind: "refused", code: "relay_actor_invalid", message: `"${actor}" is not a seat name (member@rig), so it cannot act on ${targetHostId}. Nothing was changed.` };
  }
  return { kind: "relay", actor: `${actor}@${selfHostId}`, relayHost: selfHostId };
}

export type RelayedActorReceived =
  | { kind: "accepted" }
  | { kind: "refused"; code: "relay_identity_inconsistent" | "relay_self_collision" | "relay_receiver_unresolved"; message: string };

/**
 * Whether a receiver takes the actor a relay named. `actor` is the sender header exactly as it arrived (before any self-host
 * canonicalization, which would turn this host's own qualifier into a local seat), `relayHost` the relay marker's value.
 */
export function relayedActorReceived(input: { actor: string | undefined; relayHost: string; receiverSelfHostId: string | null }): RelayedActorReceived {
  const { actor, relayHost, receiverSelfHostId } = input;
  const parts = actor === undefined ? null : partsOf(actor);
  if (actor === undefined || !parts || parts.length !== 3 || parts[2] === undefined) {
    return { kind: "refused", code: "relay_identity_inconsistent", message: `A relayed action must name its actor as member@rig@host, the seat of the host that relayed it; it named ${actor === undefined ? "no actor" : `"${actor}"`}. Upgrade OpenRig on the forwarding host (${relayHost}). Nothing was changed.` };
  }
  if (!receiverSelfHostId) {
    return { kind: "refused", code: "relay_receiver_unresolved", message: "This daemon has not resolved its own host id yet, so it cannot tell a relayed seat from one of its own. Retry once it has started. Nothing was changed." };
  }
  if (parts[2] === receiverSelfHostId || relayHost === receiverSelfHostId) {
    return { kind: "refused", code: "relay_self_collision", message: `The relayed actor ${actor} (relayed by ${relayHost}) names this host's own id "${receiverSelfHostId}"; a relay cannot act as a seat of the host it reaches. Give the two hosts different names (host.name). Nothing was changed.` };
  }
  if (parts[2] !== relayHost) {
    return { kind: "refused", code: "relay_identity_inconsistent", message: `The relayed actor ${actor} names host ${parts[2]}, but the relay came from ${relayHost}; a host relays only its own seats. Nothing was changed.` };
  }
  return { kind: "accepted" };
}
