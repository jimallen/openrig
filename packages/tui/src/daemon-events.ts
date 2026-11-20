// workspaces-di2 — the anti-corruption step between the daemon's event log and the fleet view. The daemon names its changes
// in its own language (`session.stopped`, `queue.created`, `seat.question_held`, ... about a hundred types); the fleet view
// knows only its closed FleetSignal vocabulary. This adapter is the one place that reads a daemon event name. It keeps no
// state and reads nothing from an event but its type: the view re-reads every value it shows from the daemon's routes.
import type { FleetSignal, FleetSignalKind } from "./types.js";

const ATTENTION = new Set(["seat.question_held", "seat.question_auto_answered", "seat.attention_cleared"]);
const ACTIVITY = new Set(["seat.activity_changed", "seat.rung_health", "agent.activity"]);
const MEMBERSHIP = new Set(["node.added", "node.removed", "topology.roster_recorded"]);

/** The fleet view's name for one daemon event type. Every type is a change to re-read; a type this adapter has no closer
 *  name for (a newer daemon's, say) is `other`, never dropped. */
export function fleetSignalKind(type: string): FleetSignalKind {
  if (type === "stream.ready") return "resync";
  if (type.startsWith("proof.")) return "proof";
  if (ACTIVITY.has(type)) return "activity";
  if (ATTENTION.has(type)) return "attention";
  if (type.startsWith("queue.") || type.startsWith("qitem.") || type.startsWith("inbox.")) return "queue";
  if (MEMBERSHIP.has(type) || type.startsWith("pod.") || type.startsWith("rig.")) return "membership";
  if (type.startsWith("session.") || type.startsWith("node.") || type.startsWith("seat.") || type.startsWith("restore.")
    || type.startsWith("bootstrap.")) return "seat-lifecycle";
  return "other";
}

/** One parsed frame of `/api/events` as a fleet signal; null for a frame that is not an event (no string `type`). */
export function fleetSignalOf(data: unknown): FleetSignal | null {
  if (typeof data !== "object" || data === null) return null;
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" && type !== "" ? { kind: fleetSignalKind(type) } : null;
}
