import type { NodeId } from "./types.js";
export type { NodeId } from "./types.js";
// A node's id (workspaces-pocg.7, Tier 2d of build-arch's pocg1 review, fourth id and the second of the swap pair with RigId). It is a ULID the rig repository
// generates (addNode), a string at rest (the `nodes.id` and `node_id` columns) and on the wire, and a NodeId inside the daemon, so a rig id, a session name,
// a logical id or a queue item id can no longer be passed where a node's id belongs. The brand is born in the places a string BECOMES a node id: the
// repository's generator, a route's request id, a stored row's `id` or `node_id`, an id read back out of a JSON field. The template is MessageId
// (seat-messaging/ports.ts), QitemId, LogicalId and RigId.



/** Mints the brand. Validity of the id's shape is the caller's rule, not this function's: a ULID today. Only text that IS a node id is minted (the generator, a route's explicit nodeId, a stored column, an env value the daemon wrote); a ref that may be a logical id or a name is never minted. */
export function nodeId(id: string): NodeId {
  return id as NodeId;
}
