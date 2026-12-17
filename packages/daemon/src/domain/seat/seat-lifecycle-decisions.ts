// The seat lifecycle's decisions, pure (workspaces-pocg.9.25b2; pocg9-rules: the decider). The service decides from the facts it has before a
// command's transaction; where a decision needs a fact only the transaction can read, the adapter reads it there and calls the function here.
// Values in, decision out: nothing here reads a clock, a database or a process.
import type { RigEvent } from "../rig-event-types.js";
import type { RigId } from "../rig-id.js";
import type { NodeId } from "../node-id.js";
import type { NativePermissionSelection } from "../native-permission-selection.js";

type FreshLaunched = Extract<RigEvent, { type: "seat.fresh_launched" }>;

/** seat.fresh_launched with the native session id the new row holds (blank is none, and a missing one says why), in the base's key order: the
 *  stored payload is the JSON of this object, so the order is part of the record. */
export function freshLaunchedEvent(base: Omit<FreshLaunched, "nativeSessionId" | "nativeSessionIdReason">, storedResumeToken: string | null): FreshLaunched {
  const trimmedToken = storedResumeToken?.trim();
  const nativeSessionId = trimmedToken !== undefined && trimmedToken.length > 0 ? trimmedToken : null;
  const { type, rigId, nodeId, logicalId, sessionName, sessionId, supersededSessionIds, retiringGeneration, newGeneration, ...rest } = base;
  return {
    type, rigId, nodeId, logicalId, sessionName, sessionId, supersededSessionIds, retiringGeneration, newGeneration,
    nativeSessionId,
    ...(nativeSessionId ? {} : { nativeSessionIdReason: "scrape_miss" }),
    ...rest,
  };
}

/** Whether a permission selection changes what is stored: the runtime or the mode differs (an absent selection is neither). */
export function permissionSelectionChanged(from: NativePermissionSelection | null, to: NativePermissionSelection | null): boolean {
  return from?.runtime !== to?.runtime || from?.mode !== to?.mode;
}

/** The audit fact for a permission selection, built from the transaction's previous selection and the core's requested values. */
export function permissionSelectionEvent(input: {
  rigId: RigId; nodeId: NodeId; from: NativePermissionSelection | null; to: NativePermissionSelection | null; actor: string; reason: string;
}): Extract<RigEvent, { type: "node.permissions_changed" }> {
  return { type: "node.permissions_changed", ...input, source: "seat_selection", effect: "future_launches_only" };
}
