// workspaces-0yz3: the daemon serves each node's table status as `seatStatus` (the one rule, domain/seat-status.ts) and the TUI renders it. A fixture
// node written from raw fields is served the way the daemon would serve it: the real rule, run over the node, never a copy of it in a test.
import { deriveSeatStatus, type SeatStatusFields } from "../../../daemon/src/domain/seat-status.js";

/** The node with the `seatStatus` the daemon would serve for it. A node already carrying one is left as written (a row that pins an absent or odd one). */
export function served<T extends object>(node: T): T & { seatStatus?: unknown } {
  if ("seatStatus" in node) return node;
  return { ...node, seatStatus: deriveSeatStatus(node as unknown as SeatStatusFields) };
}

/** A /nodes response body served as the daemon serves it; any other body passes through. */
export function servedNodes(body: unknown): unknown {
  return Array.isArray(body) && body.every((item) => item !== null && typeof item === "object" && "logicalId" in item) ? body.map(served) : body;
}
