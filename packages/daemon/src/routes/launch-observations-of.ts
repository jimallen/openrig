// The launch-observation store a seat route reads (workspaces-yn3o.1): createApp builds the one store on the rig database and puts it on the
// context, as it does nativePermissions; an app built without it has no store to read.
import type { AppliedLaunchObservationStore } from "../domain/applied-launch-observation-store.js";

export function launchObservationsOf(c: { get: (key: never) => unknown }): AppliedLaunchObservationStore {
  const store = c.get("launchObservations" as never) as AppliedLaunchObservationStore | undefined;
  if (!store) throw new Error("launchObservations is not wired into this app");
  return store;
}
