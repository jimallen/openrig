// The runtime vocabulary, for the CLI and any other package that must not re-type it (workspaces-pocg.12). The definition is domain/runtime.ts (workspaces-pocg.5). It exports exactly what the CLI imports; add a name when a consumer needs it.
export {
  VENDORS,
  isNativeRuntime, isVendor,
  type NativeRuntime, type Vendor,
} from "./domain/runtime.js";
