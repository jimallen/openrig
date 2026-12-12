// workspaces-yet9: who reroutes a queue item through QueueRepository.routeToFallback. A module that imports only a type, so the daemon's own
// callers (rig-lifecycle-service) name the system actor without loading the repository.
import type { IdentityProvenance } from "../identity-provenance.js";

/** Who reroutes an item, recorded on its transition. */
export interface FallbackActor {
  readonly actorSession: string;
  /** P21 §4 era-stamp of how the route learned the actor (transport:v1, claimed:v1, seat-credential:v1); null for the daemon's own moves. */
  readonly identityProvenance: IdentityProvenance | null;
}

/** The daemon's own reroutes (node removal, pod shrink): no seat acts, so the system label is the actor, as it always was. */
export const SYSTEM_FALLBACK_ACTOR: FallbackActor = { actorSession: "system:queue-fallback", identityProvenance: null };
