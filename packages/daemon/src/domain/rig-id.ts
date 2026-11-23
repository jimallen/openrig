// A rig's id (workspaces-pocg.7, Tier 2d of build-arch's pocg1 review, third id and the first of the swap pair). It is a ULID the rig repository generates
// (createRig), a string at rest (the `rig_id` columns) and on the wire, and a RigId inside the daemon, so a node id, a session name, a logical id or a
// queue item id (bare strings still, or brands of their own) can no longer be passed where a rig's id belongs. The brand is born in the places a string
// BECOMES a rig id: the repository's generator, a route's request id, a stored row's `rig_id`, an id read back out of a spec or a JSON field. The
// template is MessageId (seat-messaging/ports.ts), QitemId and LogicalId.

/** A rig's id. It names the rig for its whole life, across renames and restarts. */
export type RigId = string & { readonly __rigId: unique symbol };

/** Mints the brand. Validity of the id's shape is the caller's rule, not this function's: a ULID today. A text that may be a rig NAME is never minted: it goes through the repository's findRigByIdText, which brands only a stored id. */
export function rigId(id: string): RigId {
  return id as RigId;
}
