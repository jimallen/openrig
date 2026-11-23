// A queue item's identity (workspaces-pocg.7, Tier 2d of build-arch's pocg1 review). It is a string at rest (the `qitem_id` column) and on the
// wire, and a QitemId inside the daemon, so a rig id, a node id or a session name (bare strings still) can no longer be passed where a queue
// item's id belongs. The brand is born in exactly three places: newQitemId() (the generator, queue-repository.ts), qitemId() below for an id the
// daemon built deterministically (a Slack inbound id, a health or continuity id), one a caller supplied, or a stored row's, and the route that
// reads an id out of a request. The template is MessageId (seat-messaging/ports.ts).

/** A queue item's id. It never changes for the life of the item, and it is the key every queue operation takes. */
export type QitemId = string & { readonly __qitemId: unique symbol };

/** Mints the brand. Validity of the id's shape is the caller's rule, not this function's: the generator's `qitem-<ts>-<hex>` is one shape, a
 *  Slack inbound id and a caller-supplied id are others. */
export function qitemId(id: string): QitemId {
  return id as QitemId;
}
