// The launch-observation store a seat route reads (workspaces-yn3o.1): createApp builds the one store on the rig database and puts it on the
// context, as it does nativePermissions; an app built without it has no store to read.
import type { AppliedLaunchObservationReads } from "../domain/applied-launch-observation-reads.js";

export function launchObservationsOf(c: { get: (key: "launchObservations") => unknown }): AppliedLaunchObservationReads {
  const store = c.get("launchObservations") as AppliedLaunchObservationReads | undefined;
  if (!store) throw new Error("launchObservations is not wired into this app");
  return store;
}
