// The native permission store a seat route reads (workspaces-pocg.15.4): createApp builds the one store on the rig database and puts it on
// the context, as it does continuityStates; an app built without it has no store to read.
import type { NativePermissionStore } from "../domain/native-permission-store.js";

export function nativePermissionsOf(c: { get: (key: "nativePermissions") => unknown }): NativePermissionStore {
  const store = c.get("nativePermissions") as NativePermissionStore | undefined;
  if (!store) throw new Error("nativePermissions is not wired into this app");
  return store;
}
