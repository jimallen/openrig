import { logicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import { composeSeatName, deriveSessionName } from "./session-name.js";
import { canonicalSeatNameOf } from "./seat-destination.js";

/** A seat and the names recorded for it. Names are evidence, not identities. */
export interface SeatNameCandidate {
  readonly nodeId: NodeId;
  readonly rigName: string;
  readonly logicalId: string;
  readonly archived: boolean;
  readonly bound: string | null;
  readonly recordedNames: readonly string[];
}

export type SeatNameResolution =
  | { readonly kind: "none" }
  | { readonly kind: "unique"; readonly nodeId: NodeId }
  | { readonly kind: "ambiguous"; readonly nodeIds: readonly NodeId[] };

/** Bound seats answer only their binding. Unbound seats answer recorded names, then derived aliases. Live rigs precede archived rigs. */
export function resolveSeatName(name: string, candidates: readonly SeatNameCandidate[]): SeatNameResolution {
  const matches = candidates.map((candidate) => {
    const first = canonicalSeatNameOf(candidate.logicalId, candidate.rigName);
    const all = composeSeatName(candidate.logicalId, candidate.rigName);
    const legacy = deriveSessionName(candidate.rigName, logicalId(candidate.logicalId));
    const exact = candidate.bound === null ? candidate.recordedNames.includes(name) : candidate.bound === name;
    const derived = candidate.bound === null && (name === first || name === all || name === legacy);
    return { candidate, exact, derived };
  }).filter((entry) => entry.exact || entry.derived);
  const live = matches.filter((entry) => !entry.candidate.archived);
  const tier = live.length > 0 ? live : matches;
  const exact = tier.filter((entry) => entry.exact);
  const ids = [...new Set((exact.length > 0 ? exact : tier).map((entry) => entry.candidate.nodeId))];
  if (ids.length === 0) return { kind: "none" };
  if (ids.length === 1) return { kind: "unique", nodeId: ids[0]! };
  return { kind: "ambiguous", nodeIds: ids.sort() };
}
