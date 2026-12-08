import type { Migration } from "../migrate.js";

/** Preserve the destination TargetNode on queue_items after a seat node is removed (workspaces-ldf4.1);
 *  NULL with recorded=0 means pre-migration unrecorded, <NodeId> with recorded=1 means targetNode.node(<NodeId>),
 *  and NULL with recorded=1 means targetNode.noLocalNode(). */
export const queueItemsDestinationNodeSchema: Migration = {
  name: "149_queue_items_destination_node.sql",
  sql: `
    ALTER TABLE queue_items ADD COLUMN destination_node_id TEXT;
    ALTER TABLE queue_items ADD COLUMN destination_node_recorded INTEGER NOT NULL DEFAULT 0;
  `,
};
