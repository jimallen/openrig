// SeatReader: the inbound query port of the seat context (workspaces-pocg.23). Reads answer a Seat SNAPSHOT (immutable, consistent at read
// time), in the seat's words: no row, no node id, no snake_case. Adapters implement it (src/adapters/sqlite-seat-reader.ts); the domain
// holds the port and never the adapter.

import type { RigId } from "../rig-id.js";
import type { NodeId } from "../node-id.js";
import type { LogicalId } from "../logical-id.js";
import type { Seat, SeatId, SeatIdentity, SeatSession } from "./seat.js";
import type { NameAttachment } from "./name-attachment.js";
import type { EffortResolution } from "../seat-effort.js";
import type { NodeBinding } from "../runtime-adapter.js";

/** The one question the queue context asks the seat context (workspaces-egy6.14): which seat answers a destination name, and whether it is
 *  pane-bound. Its own interface so a consumer depends on this question alone, not on the whole reader. */
export interface SeatAttachmentQuery {
  /** The attachment of the seat that answers `name` (a session name, or a canonical `<member>@<rig>`), live rig before archived. */
  attachmentAnswering(name: string): NameAttachment;
}

export interface SeatReader extends SeatAttachmentQuery {
  /** Transcript observed for this seat occupant generation, or null when none was captured. */
  transcriptOfOccupant(sessionName: string, generation: string | null): string | null;
  /** The seat at this position, or null when the rig has none. */
  seat(id: SeatId): Seat | null;
  /** Launch occupancy from one consistent seat snapshot; null means that seat does not exist. */
  launchOccupancy(id: SeatId): { readonly bound: boolean; readonly hasLiveSession: boolean } | null;
  /** Live and detached predecessor ids captured before a fresh launch stops them. */
  freshLaunchSupersedable(id: SeatId): readonly string[];
  /** What the seat declares for its launch (runtime, working folder, agent and profile), or null when the rig has no seat there. */
  launchDeclaration(id: SeatId): SeatLaunchDeclaration | null;
  /** The seat's reasoning effort through the shared resolver (a saved choice first, else the authored one); null when the seat is unknown or the
   *  database predates the columns. */
  effortOf(id: SeatId): EffortResolution | null;
  /** Transitional: resolve the saved effort for the exact stored seat, even on an old schema. */
  savedEffortOf(node: NodeId): EffortResolution | null;
  /** The launch posture the seat's own policy and its rig's policy declare (either may be absent); null when the seat is unknown. */
  declaredLaunchPosture(id: SeatId): { seat: string | null; rig: string | null } | null;
  /** Whether this daemon's store keeps a per-seat Claude home at all (an older database does not). */
  claudeHomeSupported(): boolean;
  /** Whether this daemon's store keeps the per-seat Code Mode declaration column (`nodes.code_mode`). */
  codeModeSupported(): boolean;
  /** The seat's saved native permission selection, as the launch it would apply to `runtime` sees it. */
  permissionLaunchOverride(id: SeatId, runtime: string): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault">;
  /** The names of the MCP servers switched on for the seat, sorted; null when its stored selection cannot be read. */
  mcpServersOn(id: SeatId): string[] | null;
  /** Every seat of the rig, ordered by logical id. */
  seatsOfRig(rig: RigId): readonly Seat[];
  /** SEAT-INV-1's current occupant, or null when the seat is unknown or never ran. */
  currentOccupant(id: SeatId): SeatSession | null;
  /** The identity observation of one stored seat by node id, or null when unobserved or unreadable (fail-open). */
  identityForNode(nodeId: NodeId): SeatIdentity | null;
  /** The identity observation of every seat of the rig that has one, by logical id (a seat never observed is absent). One read, no per-seat query. */
  identityOfRig(rig: RigId): ReadonlyMap<LogicalId, SeatIdentity>;
  /** `identityOfRig` for every rig at once (one read), by rig id; a rig whose seats have no observation is absent (U12d-3a: the fleet inventory). */
  identityOfAllRigs(): ReadonlyMap<RigId, ReadonlyMap<LogicalId, SeatIdentity>>;
}

/** What a seat declares for its launch, in the seat's words. */
export interface SeatLaunchDeclaration {
  readonly runtime: string | null;
  readonly cwd: string | null;
  readonly agentRef: string | null;
  readonly profile: string | null;
}

/** Minimal read port for callers that only query a seat's saved effort choice. */
export type SeatEffortReads = Pick<SeatReader, "savedEffortOf">;

/** Minimal read port for callers that only read one seat's stored identity observation. */
export type SeatIdentityReader = Pick<SeatReader, "identityForNode">;
