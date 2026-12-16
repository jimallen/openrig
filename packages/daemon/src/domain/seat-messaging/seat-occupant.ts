import type { NodeId } from "../node-id.js";

export interface SeatRow { nodeId: NodeId; rig: string; archivedAt: string | null; occupant: string | null; conversation: string | null }

/** Missing or ambiguous live occupants provide no conversation evidence. */
export function currentConversationOfRows(rows: readonly SeatRow[]): string | null {
  const live = rows.filter((row) => row.archivedAt === null);
  const [only] = live;
  return live.length === 1 && only !== undefined ? only.conversation : null;
}
