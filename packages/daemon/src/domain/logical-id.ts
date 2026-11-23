// A seat's logical id (workspaces-pocg.7, Tier 2d of build-arch's pocg1 review, second id). It is `<pod>.<member>` in a pod rig and a bare name in a flat
// one, a string at rest (the `logical_id` column) and on the wire, and a LogicalId inside the daemon, so a rig id, a node id, a session name or a
// queue item id (bare strings still, or QitemId) can no longer be passed where a seat's logical id belongs. The brand is born in two places only:
// qualifyLogicalId() below, the one place the pod.member grammar is written, and logicalId() for an id that already exists as text (a stored row,
// a route's request id, a spec's own text). The template is MessageId (seat-messaging/ports.ts) and QitemId (qitem-id.ts).

/** A seat's logical id inside its rig. It names the seat across restarts, so it never changes while the seat exists. */
export type LogicalId = string & { readonly __logicalId: unique symbol };

/** Mints the brand. Validity of the id's shape is the caller's rule, not this function's: a flat rig's logical id has no pod part. */
export function logicalId(id: string): LogicalId {
  return id as LogicalId;
}

/** The logical id of member `memberId` of pod `podId`: the pod.member grammar, in one place. Pure concatenation, no normalisation. */
export function qualifyLogicalId(podId: string, memberId: string): LogicalId {
  return logicalId(`${podId}.${memberId}`);
}
